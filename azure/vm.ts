import { z } from "npm:zod@4.3.6";
import {
  az,
  azCall,
  azOpts,
  AzureGlobalArgsSchema,
  type AzureMethodContext,
  ConfirmArg,
  DryRunArg,
  isAzNotFound,
  logWarning,
  plannedChangeResource,
  pollUntilReady,
  requireConfirm,
  requireResourceGroup,
  sanitizeInstanceName,
  writePlannedChange,
} from "./_helpers.ts";
import {
  convergeCreate,
  declaredTags,
  firstNonUpdatable,
  tagSetArgs,
} from "./_converge_create.ts";
import { normLocation } from "./_resource_view.ts";

/** Size used on create when the caller does not supply one. */
const DEFAULT_VM_SIZE = "Standard_B2s";

/**
 * Comparable form of an image: `publisher:offer:sku` (lower case) for a
 * marketplace URN, the lower-cased id for a custom image id, and undefined
 * for an alias such as "Ubuntu2204" (aliases cannot be compared reliably, so
 * they are not compared).
 */
function imageKeyFromArg(image: string): string | undefined {
  if (image.startsWith("/")) return image.toLowerCase();
  const parts = image.split(":");
  return parts.length === 4
    ? parts.slice(0, 3).join(":").toLowerCase()
    : undefined;
}

/** The same comparable form, read from a VM's storageProfile.imageReference. */
function imageKeyFromVm(vm: Record<string, unknown>): string | undefined {
  const ref = (vm.storageProfile as Record<string, unknown> | undefined)
    ?.imageReference as Record<string, unknown> | undefined;
  if (!ref) return undefined;
  if (typeof ref.id === "string" && ref.id) return ref.id.toLowerCase();
  if (ref.publisher && ref.offer && ref.sku) {
    return `${ref.publisher}:${ref.offer}:${ref.sku}`.toLowerCase();
  }
  return undefined;
}

/** Last segment of an ARM id (lower case), or "" when there is none. */
function idName(id: unknown): string {
  return typeof id === "string" && id ? (id.split("/").pop() ?? "") : "";
}

/** Value following `segment` in an ARM id, e.g. the VNet in a subnet id. */
function idSegment(id: unknown, segment: string): string {
  if (typeof id !== "string") return "";
  const parts = id.split("/");
  const i = parts.findIndex((p) => p.toLowerCase() === segment.toLowerCase());
  return i >= 0 && parts[i + 1] ? parts[i + 1] : "";
}

/** Comparable network view of a VM's primary NIC. */
interface NicView {
  vnetName: string;
  subnetName: string;
  nsgName: string;
  publicIpAddress: string;
  /** Full ARM ids, compared when the caller declared an id (`/...`). */
  subnetId: string;
  nsgId: string;
  publicIpId: string;
  /** Resource group of the subnet's VNet. */
  vnetResourceGroup: string;
}

/** True for a declared value that is a full ARM id rather than a name. */
function isArmId(v: string | undefined): v is string {
  return typeof v === "string" && v.startsWith("/");
}

/** Placeholder used when the VM has no readable primary NIC. */
const NO_NIC = "<no readable primary NIC>";

function nicView(nic: Record<string, unknown>): NicView {
  const configs = (nic.ipConfigurations ?? []) as Array<
    Record<string, unknown>
  >;
  const ipc = configs.find((c) => c.primary === true) ?? configs[0] ?? {};
  const subnetId = (ipc.subnet as Record<string, unknown> | undefined)?.id;
  const pip = (ipc.publicIPAddress ?? ipc.publicIpAddress) as
    | Record<string, unknown>
    | undefined;
  const nsgId =
    (nic.networkSecurityGroup as Record<string, unknown> | undefined)
      ?.id;
  return {
    vnetName: idSegment(subnetId, "virtualNetworks"),
    subnetName: idSegment(subnetId, "subnets"),
    nsgName: idName(nsgId),
    publicIpAddress: idName(pip?.id),
    subnetId: typeof subnetId === "string" ? subnetId : "",
    nsgId: typeof nsgId === "string" ? nsgId : "",
    publicIpId: typeof pip?.id === "string" ? pip.id : "",
    vnetResourceGroup: idSegment(subnetId, "resourceGroups"),
  };
}

// Raw Azure VM record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VmSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
    resourceGroup: z.string(),
    hardwareProfile: z.record(z.string(), z.unknown()).optional(),
    storageProfile: z.record(z.string(), z.unknown()).optional(),
    osProfile: z.record(z.string(), z.unknown()).optional(),
    networkProfile: z.record(z.string(), z.unknown()).optional(),
    provisioningState: z.string().optional(),
    powerState: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

// Raw Azure VM instance-view record: declared fields are the ones read by this extension and its workflows; the rest of the payload is kept verbatim.
const VmInstanceViewSchema = z
  .object({
    name: z.string(),
    computerName: z.string().optional(),
    osName: z.string().optional(),
    osVersion: z.string().optional(),
    vmAgent: z.record(z.string(), z.unknown()).optional(),
    statuses: z.array(z.record(z.string(), z.unknown())).optional(),
    disks: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();

/**
 * Result of one `az vm run-command invoke`: the CLI returns `{ value: [...] }`
 * (one entry per output stream), which is not an instance view, so it gets its
 * own spec. Built by this extension, so strict.
 */
/**
 * Outcome of a power-state change (start): whether the VM reached the
 * expected power state before the poll gave up. Built by this extension, so
 * strict.
 */
const PowerTransitionSchema = z.object({
  vm: z.string(),
  resourceGroup: z.string(),
  action: z.string(),
  expectedState: z.string(),
  reached: z.boolean(),
  observedPowerState: z.string().nullish(),
  checkedAt: z.string(),
});

const RunCommandResultSchema = z.object({
  vm: z.string().describe("VM name"),
  resourceGroup: z.string(),
  commandId: z.string(),
  value: z
    .array(z.record(z.string(), z.unknown()))
    .describe("Output streams (code, level, displayStatus, message)"),
  ranAt: z.string(),
});

/**
 * The single instance name of a VM's records: resource group plus VM name, so
 * same-named VMs in different resource groups never overwrite each other.
 */
export function vmInstanceName(resourceGroup: string, name: string): string {
  return sanitizeInstanceName(`${resourceGroup}--${name}`);
}

const ListArgs = z.object({
  resourceGroup: z
    .string()
    .optional()
    .describe("Resource group name. Omit to list across subscription."),
});

const GetArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const SyncArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const GetInstanceViewArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
});

const CreateArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  location: z.string().describe("Azure region, e.g. eastus2"),
  size: z
    .string()
    .optional()
    .describe(
      "VM size, e.g. Standard_B2s, Standard_D4s_v5. Default Standard_B2s on create; compared against an existing VM only when supplied.",
    ),
  image: z
    .string()
    .describe(
      "OS image URN, e.g. 'Canonical:ubuntu-24_04-lts:server:latest', 'MicrosoftWindowsServer:WindowsServer:2022-datacenter-g2:latest'",
    ),
  adminUsername: z.string().describe("Admin username"),
  adminPassword: z
    .string()
    .optional()
    .meta({ sensitive: true })
    .describe(
      "Admin password (Windows or password-based Linux). Use: ${{ vault.get('azure', 'VM_ADMIN_PASSWORD') }}",
    ),
  sshKeyValue: z
    .string()
    .optional()
    .meta({ sensitive: true })
    .describe(
      "SSH public key for Linux VMs. Use: ${{ vault.get('azure', 'SSH_PUBLIC_KEY') }}",
    ),
  generateSshKeys: z
    .boolean()
    .optional()
    .describe("Auto-generate SSH keys if none exist"),
  vnetName: z.string().optional().describe(
    "Existing VNet name. Requires subnetName. With a subnet name, the VNet must be in the VM's resource group and is sent as --vnet-name; with a full subnet id, az takes the VNet from the id, --vnet-name is not sent, and vnetName is only compared against an existing VM.",
  ),
  subnetName: z.string().optional().describe(
    "Existing subnet: a name (requires vnetName, VNet in the VM's resource group) or a full subnet ARM id (any resource group; vnetName optional).",
  ),
  nsgName: z
    .string()
    .optional()
    .describe(
      'Existing NSG to attach to the NIC: a name in the VM\'s resource group, or a full ARM id. Pass "" for no NSG.',
    ),
  publicIpAddress: z
    .string()
    .optional()
    .describe(
      "Public IP name or full ARM id, or empty string for no public IP",
    ),
  osDiskSizeGb: z.number().optional().describe("OS disk size in GB"),
  dataDiskSizes: z
    .array(z.number())
    .optional()
    .describe("Data disk sizes in GB, e.g. [128, 256]"),
  tags: z
    .record(z.string(), z.string())
    .optional()
    .describe("Tags as key=value pairs"),
  dryRun: DryRunArg,
  confirm: ConfirmArg.describe(
    "Needed only when the VM already exists and a declared tag differs: the live run then updates just those tags. Any other difference is refused.",
  ),
}).superRefine((a, ctx) => {
  // az vm create treats a --vnet-name without --subnet (or a bare subnet
  // name without --vnet-name) as a request to create networking, which can
  // re-PUT an existing VNet. Require the pair, or a full subnet id.
  const subnetIsId = typeof a.subnetName === "string" &&
    a.subnetName.startsWith("/");
  if (a.subnetName !== undefined && !subnetIsId && a.vnetName === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["vnetName"],
      message:
        "subnetName given as a name needs vnetName too (or pass subnetName as a full subnet ARM id)",
    });
  }
  if (a.vnetName !== undefined && a.subnetName === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["subnetName"],
      message:
        "vnetName needs subnetName: without it az treats the VNet as new and could re-PUT an existing VNet",
    });
  }
});

const DeleteArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  forceDeleteDataDisks: z
    .boolean()
    .optional()
    .describe("Also delete attached data disks"),
  dryRun: DryRunArg,
  confirm: ConfirmArg,
});

const StartArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
});

const StopArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
});

const DeallocateArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  hibernate: z
    .boolean()
    .optional()
    .describe(
      "Hibernate the VM instead of a plain deallocate (VM must be created with hibernation enabled)",
    ),
  dryRun: DryRunArg,
});

const RestartArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
});

const ResizeArgs = z.object({
  name: z.string().describe("VM name"),
  size: z.string().describe("New VM size, e.g. Standard_D4s_v5"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  dryRun: DryRunArg,
});

const ListSizesArgs = z.object({
  location: z.string().describe("Azure region, e.g. eastus2"),
});

const RunCommandArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  commandId: z
    .string()
    .default("RunShellScript")
    .describe(
      "Command ID: RunShellScript (Linux) or RunPowerShellScript (Windows)",
    ),
  scripts: z
    .array(z.string())
    .meta({ sensitive: true })
    .describe(
      "Script lines to execute on the VM. Sensitive: never written to a plan, log or record.",
    ),
  dryRun: DryRunArg,
});

const AssignIdentityArgs = z.object({
  name: z.string().describe("VM name"),
  resourceGroup: z.string().optional().describe("Resource group name"),
  userAssignedIdentities: z
    .array(z.string())
    .optional()
    .describe(
      "Resource ids of user-assigned identities to attach as well. Omit for system-assigned only.",
    ),
  dryRun: DryRunArg,
});

/**
 * `@dougschaefer/azure-vm` model — manage Azure virtual machines through the
 * Azure CLI. Enumerate VMs across a subscription or resource group with power
 * state, size, OS, and network attributes, and drive lifecycle operations
 * (start, deallocate, restart) against a specific instance.
 */
export const model = {
  type: "@dougschaefer/azure-vm",
  version: "2026.12.17.1",
  globalArguments: AzureGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Mutating methods default to dryRun: true (plan only, recorded as plannedChange); deletes also need confirm: true to run live. VM and instance-view records are now named <resourceGroup>--<vm> (were <vm>), so same-named VMs in different resource groups no longer overwrite each other; re-run list to repopulate. runCommand output moves to its own runCommandResult spec, and its scripts are sensitive (never planned, logged or stored). globalArguments unchanged, so stored attributes carry over as-is." +
        " Dry-run plan targets are now <resourceGroup>/<vm> (plan instance names follow), and the runCommand plan redacts every script line explicitly, including lines that look like az flags. " +
        "start now uses its readiness poll: it writes a powerTransition record (reached true/false) and logs a WARNING when the VM did not report PowerState/running in time, instead of always reporting started; readiness polls stop when the run is cancelled. " +
        "create reads the VM first: an existing VM that matches the declared location, size (only when supplied; Standard_B2s is applied on create only), marketplace image and declared tags is left alone; a differing declared tag is updated in place with confirm; any other difference is refused, and az vm create is never re-run over an existing VM. " +
        "The comparison also covers the admin username, and, when supplied, the OS disk size, the sorted data disk sizes and (by reading the primary NIC) the subnet, NSG and public IP; a declared network argument against a VM with no readable primary NIC is refused. Image aliases such as Ubuntu2204 are not compared; pass a full URN to have the image checked. " +
        "Network arguments given as a full ARM id (starting with /) are compared with the NIC's full id, ignoring case; names are compared by name, and a declared vnetName must be in the VM's resource group unless subnetName is a full subnet id. An explicit empty nsgName is sent as --nsg \"\". vnetName now requires subnetName, and a subnet name requires vnetName (a full subnet id does not); with a full subnet id --vnet-name is not sent, because az takes the VNet from the id.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.1",
      description:
        "No change to this model's arguments, methods or resource data. Every az call now refuses an argument az would read as an @file reference (a value starting with '@', or with '@' right after its first '='); such a value used to make az read a local file into the request. runCommand's script lines are exempt, since PowerShell and batch syntax legitimately put '@' there.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.1",
      description:
        "Adds the backend (cli or api), auth, cloud, clientId, clientSecret and accessToken global arguments (and tenantId where the model is subscription-scoped). " +
        "All are optional or defaulted, so an existing definition keeps running on the az CLI and the az login session unchanged. No change to methods' arguments or to resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    vm: {
      description: "Azure virtual machine",
      schema: VmSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    instanceView: {
      description: "VM instance view with power state and agent status",
      schema: VmInstanceViewSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    runCommandResult: {
      description:
        "Output of one run-command invocation (the script itself is never stored)",
      schema: RunCommandResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    powerTransition: {
      description:
        "Whether a start reached PowerState/running before the readiness poll gave up",
      schema: PowerTransitionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    plannedChange: plannedChangeResource,
  },
  methods: {
    list: {
      description:
        "List VMs in a resource group (or all in the subscription if no resource group specified). Includes power state.",
      arguments: ListArgs,
      execute: async (
        args: z.infer<typeof ListArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const cmdArgs = ["vm", "list", "--show-details"];
        const rg = args.resourceGroup || g.resourceGroup;
        if (rg) {
          cmdArgs.push("--resource-group", rg);
        }

        const vms =
          (await az(cmdArgs, g.subscriptionId, azOpts(context))) as Array<
            Record<string, unknown>
          >;

        context.logger.info("Found {count} VMs", { count: vms.length });

        const handles = [];
        for (const vm of vms) {
          const handle = await context.writeResource(
            "vm",
            vmInstanceName(
              String(vm.resourceGroup ?? rg ?? ""),
              vm.name as string,
            ),
            vm,
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    get: {
      description: "Get a single VM with instance details.",
      arguments: GetArgs,
      execute: async (
        args: z.infer<typeof GetArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh the stored state of a VM without making changes. Useful for drift detection and monitoring.",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        context.logger.info("Synced VM {name}", { name: args.name });
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    getInstanceView: {
      description:
        "Get the instance view of a VM — power state, agent status, disk status.",
      arguments: GetInstanceViewArgs,
      execute: async (
        args: z.infer<typeof GetInstanceViewArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const view = await az(
          [
            "vm",
            "get-instance-view",
            "--name",
            args.name,
            "--resource-group",
            rg,
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "instanceView",
          vmInstanceName(rg, args.name),
          view,
        );
        return { dataHandles: [handle] };
      },
    },

    create: {
      description:
        "Create a virtual machine. Creates NIC, public IP, and OS disk automatically unless specified. dryRun defaults true (plan only); pass dryRun false to create. " +
        "Reads first: az vm create is never re-run over an existing VM. Against an existing VM it compares location, admin username, the marketplace image (publisher:offer:sku of a URN) or custom image id, and, only when supplied, size, OS disk size, the sorted data disk sizes and the declared tag keys. " +
        "Image aliases such as Ubuntu2204 are not compared, because the alias table changes between az versions; pass a full URN to have the image checked. " +
        "When any of vnetName, subnetName, nsgName or publicIpAddress is supplied, it also reads the VM's primary NIC and compares its subnet, NSG and public IP: a value starting with / is a full ARM id and is compared with the NIC's full id (ignoring case), anything else is compared by name, and a declared vnetName must also be in the VM's resource group unless subnetName is a full id (an empty publicIpAddress or nsgName means none); if the VM has no readable primary NIC, a declared network argument is refused. " +
        "A differing declared tag is updated in place with az vm update (needs confirm); any other difference is refused with nothing sent (use resize for a size change). The admin password and SSH key are never compared or stored.",
      arguments: CreateArgs,
      execute: async (
        args: z.infer<typeof CreateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const size = args.size ?? DEFAULT_VM_SIZE;
        const cmdArgs = [
          "vm",
          "create",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--location",
          args.location,
          "--size",
          size,
          "--image",
          args.image,
          "--admin-username",
          args.adminUsername,
        ];

        if (args.adminPassword) {
          cmdArgs.push("--admin-password", args.adminPassword);
        }
        if (args.sshKeyValue) {
          cmdArgs.push("--ssh-key-value", args.sshKeyValue);
        }
        if (args.generateSshKeys) {
          cmdArgs.push("--generate-ssh-keys");
        }
        // With a full subnet id az takes the VNet from the id, so
        // --vnet-name is sent only with a subnet name. vnetName is still
        // compared against an existing VM's NIC either way.
        if (args.vnetName && !args.subnetName?.startsWith("/")) {
          cmdArgs.push("--vnet-name", args.vnetName);
        }
        if (args.subnetName) {
          cmdArgs.push("--subnet", args.subnetName);
        }
        if (args.nsgName !== undefined) {
          // "" asks az for no NSG (mirrors publicIpAddress ""), so a re-run
          // declaring "" matches a NIC without one.
          cmdArgs.push("--nsg", args.nsgName);
        }
        if (args.publicIpAddress !== undefined) {
          cmdArgs.push(
            "--public-ip-address",
            args.publicIpAddress || "",
          );
        }
        if (args.osDiskSizeGb) {
          cmdArgs.push("--os-disk-size-gb", args.osDiskSizeGb.toString());
        }
        if (args.dataDiskSizes && args.dataDiskSizes.length > 0) {
          cmdArgs.push(
            "--data-disk-sizes-gb",
            ...args.dataDiskSizes.map((s) => s.toString()),
          );
        }
        if (args.tags) {
          const tagPairs = Object.entries(args.tags).map(
            ([k, v]) => `${k}=${v}`,
          );
          cmdArgs.push("--tags", ...tagPairs);
        }

        const showVm = () =>
          az(
            [
              "vm",
              "show",
              "--name",
              args.name,
              "--resource-group",
              rg,
              "--show-details",
            ],
            g.subscriptionId,
            azOpts(context),
          ) as Promise<Record<string, unknown> | null>;

        const networkDeclared = args.vnetName !== undefined ||
          args.subnetName !== undefined || args.nsgName !== undefined ||
          args.publicIpAddress !== undefined;
        // Filled by the read below when network args are declared; the NIC is
        // compared but never persisted.
        let nic: NicView | undefined;
        const readVm = async () => {
          const vm = await showVm();
          if (!vm || !networkDeclared) return vm;
          const nics = (((vm.networkProfile as
            | Record<string, unknown>
            | undefined)?.networkInterfaces) ?? []) as Array<
              Record<string, unknown>
            >;
          const primary = nics.find((n) => n.primary === true) ?? nics[0];
          const missing = {
            vnetName: NO_NIC,
            subnetName: NO_NIC,
            nsgName: NO_NIC,
            publicIpAddress: NO_NIC,
            subnetId: NO_NIC,
            nsgId: NO_NIC,
            publicIpId: NO_NIC,
            vnetResourceGroup: NO_NIC,
          };
          if (typeof primary?.id !== "string" || !primary.id) {
            nic = missing;
            return vm;
          }
          try {
            // The id carries the subscription, so none is passed.
            const raw = await az(
              ["network", "nic", "show", "--ids", primary.id],
              undefined,
              azOpts(context),
            ) as Record<string, unknown> | null;
            nic = raw ? nicView(raw) : missing;
          } catch (err) {
            // A NIC that is gone must not make the VM read as absent (that
            // would re-run create); it is refused below instead. Any other
            // read error fails closed.
            if (!isAzNotFound(err)) throw err;
            nic = missing;
          }
          return vm;
        };

        // Read first: an existing VM either matches the declared fields or
        // the difference is refused. `az vm create` is never re-run over an
        // existing VM (it would try to re-provision the OS profile, NIC and
        // disks). The admin password and SSH key are never compared.
        const { dataHandles } = await convergeCreate<Record<string, unknown>>(
          context,
          args,
          {
            method: "create",
            target: `${rg}/${args.name}`,
            what: `VM ${rg}/${args.name}`,
            read: readVm,
            desired: {
              location: normLocation(args.location),
              size: args.size,
              image: imageKeyFromArg(args.image),
              adminUsername: args.adminUsername,
              osDiskSizeGb: args.osDiskSizeGb,
              dataDiskSizes: args.dataDiskSizes,
              // A declared value starting with "/" is a full ARM id and is
              // compared against the NIC's full id (case-insensitive);
              // otherwise names are compared. A declared vnetName also pins
              // the VNet's resource group (the VM's own group unless the
              // subnet was given as an id), so a same-named VNet in another
              // group does not match.
              vnetName: args.vnetName,
              vnetResourceGroup: args.vnetName === undefined
                ? undefined
                : isArmId(args.subnetName)
                ? idSegment(args.subnetName, "resourceGroups")
                : rg,
              subnetName: isArmId(args.subnetName)
                ? undefined
                : args.subnetName,
              subnetId: isArmId(args.subnetName) ? args.subnetName : undefined,
              nsgName: isArmId(args.nsgName) ? undefined : args.nsgName,
              nsgId: isArmId(args.nsgName) ? args.nsgName : undefined,
              publicIpAddress: isArmId(args.publicIpAddress)
                ? undefined
                : args.publicIpAddress,
              publicIpId: isArmId(args.publicIpAddress)
                ? args.publicIpAddress
                : undefined,
              tags: declaredTags(args.tags),
            },
            compare: {
              view: (cur) => {
                const storage = (cur.storageProfile ?? {}) as Record<
                  string,
                  unknown
                >;
                const osDisk = (storage.osDisk ?? {}) as Record<
                  string,
                  unknown
                >;
                const dataDisks = (storage.dataDisks ?? []) as Array<
                  Record<string, unknown>
                >;
                return {
                  location: normLocation(cur.location),
                  size: (cur.hardwareProfile as
                    | Record<string, unknown>
                    | undefined)?.vmSize,
                  image: imageKeyFromVm(cur),
                  adminUsername:
                    (cur.osProfile as Record<string, unknown> | undefined)
                      ?.adminUsername,
                  osDiskSizeGb: osDisk.diskSizeGb,
                  dataDiskSizes: dataDisks.map((d) => d.diskSizeGb),
                  ...(nic ?? {}),
                  tags: cur.tags ?? {},
                };
              },
            },
            calls: [azCall(cmdArgs, g.subscriptionId)],
            write: async () => {
              await az(cmdArgs, g.subscriptionId, azOpts(context));
              context.logger.info(
                "Created VM {name} ({size}) in {location}",
                { name: args.name, size, location: args.location },
              );
              // Poll until VM is running
              const ready = await pollUntilReady(async () => {
                try {
                  const view = await az(
                    [
                      "vm",
                      "get-instance-view",
                      "--name",
                      args.name,
                      "--resource-group",
                      rg,
                    ],
                    g.subscriptionId,
                    azOpts(context),
                  ) as Record<string, unknown>;
                  const statuses = (view.statuses ?? []) as Array<
                    Record<string, string>
                  >;
                  return statuses.some((s) => s.code === "PowerState/running");
                } catch {
                  return false;
                }
              }, { label: `VM ${args.name} ready`, signal: context.signal });
              if (!ready) {
                logWarning(
                  context.logger,
                  "VM {name} created but readiness polling timed out",
                  { name: args.name },
                );
              }
              return null;
            },
            applyDiff: (diff) => {
              const bad = firstNonUpdatable(diff, ["tags."]);
              if (bad === "size") {
                return {
                  refuse:
                    "a size change restarts the VM; use the resize method for it",
                };
              }
              if (bad) {
                return { refuse: `${bad} cannot change on an existing VM` };
              }
              const argv = [
                "vm",
                "update",
                "--name",
                args.name,
                "--resource-group",
                rg,
                ...tagSetArgs(diff),
              ];
              return {
                calls: [azCall(argv, g.subscriptionId)],
                write: () => az(argv, g.subscriptionId, azOpts(context)),
              };
            },
            childConfig: "its OS profile, NICs and disks",
            reread: showVm,
            persist: (vm) =>
              context.writeResource("vm", vmInstanceName(rg, args.name), vm),
          },
        );
        return { dataHandles };
      },
    },

    delete: {
      description:
        "Delete a virtual machine. Note: associated NIC, OS disk, and public IP are NOT automatically deleted — clean up separately. dryRun defaults true; a live delete needs dryRun false AND confirm true.",
      arguments: DeleteArgs,
      execute: async (
        args: z.infer<typeof DeleteArgs>,
        context: AzureMethodContext,
      ) => {
        requireConfirm(args, "vm.delete");
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "delete",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--yes",
          "--no-wait",
        ];

        if (args.forceDeleteDataDisks) {
          cmdArgs.push("--force-deletion", "true");
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "delete",
            target: `${rg}/${args.name}`,
            destructive: true,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Initiated deletion of VM {name}", {
          name: args.name,
        });

        return { dataHandles: [] };
      },
    },

    start: {
      description:
        "Start a stopped/deallocated VM, then poll for PowerState/running (up to 120s) and write a powerTransition record saying whether it got there. dryRun defaults true (plan only); pass dryRun false to start.",
      arguments: StartArgs,
      execute: async (
        args: z.infer<typeof StartArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "start",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "start",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Start sent for VM {name}; waiting for running", {
          name: args.name,
        });

        const reached = await pollUntilReady(async () => {
          try {
            const view = await az(
              [
                "vm",
                "get-instance-view",
                "--name",
                args.name,
                "--resource-group",
                rg,
              ],
              g.subscriptionId,
              azOpts(context),
            ) as Record<string, unknown>;
            const statuses = (view.statuses ?? []) as Array<
              Record<string, string>
            >;
            return statuses.some((s) => s.code === "PowerState/running");
          } catch {
            return false;
          }
        }, {
          intervalMs: 3000,
          timeoutMs: 120000,
          label: `VM ${args.name} start`,
          signal: context.signal,
        });

        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const observed = (vm as Record<string, unknown> | null)?.powerState;
        if (reached) {
          context.logger.info("VM {name} is running", { name: args.name });
        } else {
          logWarning(
            context.logger,
            "VM {name}: start was sent but the VM did not report PowerState/running within 120s (power state {state})",
            { name: args.name, state: observed ?? "unknown" },
          );
        }
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        const transition = await context.writeResource(
          "powerTransition",
          `${vmInstanceName(rg, args.name)}--start`,
          {
            vm: args.name,
            resourceGroup: rg,
            action: "start",
            expectedState: "PowerState/running",
            reached,
            observedPowerState: typeof observed === "string" ? observed : null,
            checkedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle, transition] };
      },
    },

    stop: {
      description:
        "Power off a VM without deallocating (still incurs compute charges). dryRun defaults true (plan only); pass dryRun false to stop.",
      arguments: StopArgs,
      execute: async (
        args: z.infer<typeof StopArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "stop",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "stop",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Stopped VM {name}", { name: args.name });

        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    deallocate: {
      description:
        "Deallocate a VM (releases compute resources, stops charges). Optionally hibernate instead, preserving the in-memory state. dryRun defaults true (plan only); pass dryRun false to deallocate.",
      arguments: DeallocateArgs,
      execute: async (
        args: z.infer<typeof DeallocateArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "deallocate",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.hibernate) cmdArgs.push("--hibernate", "true");
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "deallocate",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Deallocated VM {name}", { name: args.name });

        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    restart: {
      description:
        "Restart a running VM. dryRun defaults true (plan only); pass dryRun false to restart.",
      arguments: RestartArgs,
      execute: async (
        args: z.infer<typeof RestartArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "restart",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "restart",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Restarted VM {name}", { name: args.name });

        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    resize: {
      description:
        "Resize a VM to a different size. VM must be deallocated first for some size changes. dryRun defaults true (plan only); pass dryRun false to resize.",
      arguments: ResizeArgs,
      execute: async (
        args: z.infer<typeof ResizeArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "resize",
          "--name",
          args.name,
          "--size",
          args.size,
          "--resource-group",
          rg,
        ];
        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "resize",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }
        await az(cmdArgs, g.subscriptionId, azOpts(context));

        context.logger.info("Resized VM {name} to {size}", {
          name: args.name,
          size: args.size,
        });

        const vm = await az(
          [
            "vm",
            "show",
            "--name",
            args.name,
            "--resource-group",
            rg,
            "--show-details",
          ],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },

    listSizes: {
      description: "List available VM sizes in a location.",
      arguments: ListSizesArgs,
      execute: async (
        args: z.infer<typeof ListSizesArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const sizes = await az(
          ["vm", "list-sizes", "--location", args.location],
          g.subscriptionId,
          azOpts(context),
        );

        const sizeList = sizes as Array<Record<string, unknown>>;
        context.logger.info("Found {count} VM sizes in {location}", {
          count: sizeList.length,
          location: args.location,
        });

        return { dataHandles: [] };
      },
    },

    runCommand: {
      description:
        "Run a shell command on a VM via the Azure VM Run Command extension. dryRun defaults true: the plan records the call with every script line redacted (scripts are sensitive and never planned, logged or stored); pass dryRun false to run.",
      arguments: RunCommandArgs,
      execute: async (
        args: z.infer<typeof RunCommandArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);
        const cmdArgs = [
          "vm",
          "run-command",
          "invoke",
          "--name",
          args.name,
          "--resource-group",
          rg,
          "--command-id",
          args.commandId,
          "--scripts",
          ...args.scripts,
        ];

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "runCommand",
            target: `${rg}/${args.name}`,
            // Redact every script line explicitly: a line can look like an az
            // flag ("-- comment"), so azCall's list detection is not relied on.
            calls: [
              azCall(
                [
                  ...cmdArgs.slice(0, cmdArgs.length - args.scripts.length),
                  ...args.scripts.map(() => "<redacted>"),
                ],
                g.subscriptionId,
              ),
            ],
          });
        }

        const result = await az(cmdArgs, g.subscriptionId, {
          ...azOpts(context),
          // Keep script text out of the thrown error if az echoes it back.
          secrets: args.scripts,
          // Script lines legitimately contain '@' after '=' (PowerShell
          // `$h=@{...}`, `$a=@(...)`) or lead with it (batch `@echo off`), so
          // the @file guard skips them; every other argument is checked.
          fileExpansionExempt: [
            cmdArgs.length - args.scripts.length,
            cmdArgs.length,
          ],
        });

        context.logger.info("Executed command on VM {name}", {
          name: args.name,
        });

        if (!result) return { dataHandles: [] };
        const value = Array.isArray((result as { value?: unknown })?.value)
          ? (result as { value: Array<Record<string, unknown>> }).value
          : [];
        const handle = await context.writeResource(
          "runCommandResult",
          vmInstanceName(rg, args.name),
          {
            vm: args.name,
            resourceGroup: rg,
            commandId: args.commandId,
            value,
            ranAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    assignIdentity: {
      description:
        "Enable a system-assigned managed identity on a VM (idempotent). Grants nothing on its own — the identity has no role assignments until one is made — so this is safe to run across a fleet. dryRun defaults true (plan only); pass dryRun false to assign.",
      arguments: AssignIdentityArgs,
      execute: async (
        args: z.infer<typeof AssignIdentityArgs>,
        context: AzureMethodContext,
      ) => {
        const g = context.globalArgs;
        const rg = requireResourceGroup(args.resourceGroup, g.resourceGroup);

        const cmdArgs = [
          "vm",
          "identity",
          "assign",
          "--name",
          args.name,
          "--resource-group",
          rg,
        ];
        if (args.userAssignedIdentities?.length) {
          cmdArgs.push("--identities", ...args.userAssignedIdentities);
        }

        if (args.dryRun) {
          return await writePlannedChange(context, {
            method: "assignIdentity",
            target: `${rg}/${args.name}`,
            calls: [azCall(cmdArgs, g.subscriptionId)],
          });
        }

        await az(cmdArgs, g.subscriptionId, azOpts(context));
        context.logger.info("Assigned managed identity to VM {name}", {
          name: args.name,
        });

        // Re-read rather than trust the assign call's own output: it returns the
        // identity alone, and the point of the dataset is the VM's state.
        const vm = await az(
          ["vm", "show", "--name", args.name, "--resource-group", rg],
          g.subscriptionId,
          azOpts(context),
        );
        const handle = await context.writeResource(
          "vm",
          vmInstanceName(rg, args.name),
          vm,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
