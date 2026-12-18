# @dougschaefer/azure

Azure infrastructure management for [Swamp](https://swamp.club), covering 44
model types across compute, networking, data services, security, RBAC, Azure
Policy, Defender for Cloud, Entra ID directory, monitoring, DNS, DevOps, Azure
AI Foundry (accounts, model deployments, projects, quota), AI Search, Cosmos DB,
PostgreSQL Flexible Server, Static Web Apps, Service Bus, Event Grid, Recovery
Services, Log Analytics, subscription-wide topology visualization, and the Azure
AI Vision Face REST API for identity-aware room workflows. By default methods
run through the Azure CLI as a subprocess, so authentication delegates to
whatever `az login` session is active on the machine and there is nothing
proprietary sitting between you and your subscription. Where the CLI covers an
API poorly (Cost Management, Resource Graph, Advisor, Consumption, some
Microsoft Graph calls), the model calls the REST API directly. Every model can
also run on the REST APIs instead of the CLI, with a service principal or
managed identity in place of `az login`, which suits a server or a container
with no CLI installed; see [CLI or REST API](#cli-or-rest-api) below.
`azure-face` is the one data-plane type that does not use either: it is
authenticated by a per-resource subscription key supplied via vault (see Setup
below).

Container Apps, Container Apps Jobs, and Azure Container Registry are covered by
the companion extension
[`@rkcoleman/azure-containers`](https://github.com/rkcoleman/swamp-azure-containers),
which is designed to compose with these models.

The extension goes beyond standard CRUD. The topology model performs
subscription-wide inventory across 16 resource types, generates Azure-branded
Mermaid diagrams of resource group network architecture, estimates monthly costs
against the public Azure Retail Pricing API, and exports ARM templates for IaC
documentation. The DNS model handles zone and record lifecycle with
enum-validated record types. The DevOps model covers projects, repos, pipelines,
builds, and work items so you can wire CI/CD operations into the same workflows
that manage the infrastructure those pipelines deploy to.

Most models include a `sync` method that refreshes stored state without making
changes, which means you can keep your swamp data current with what actually
exists in Azure and use CEL expressions to reference live resource attributes in
downstream workflows.

## Models

The extension ships 44 model types, each available as its own
`@dougschaefer/azure-*` type. The table summarizes what each type covers, and
the full method list for every type is in the
[Method Reference](#method-reference) further down.

| Model Type                       | Description                                                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `azure-vm`                       | Virtual machines with full lifecycle, remote command execution, and size enumeration                                                                                                    |
| `azure-disk`                     | Managed disks with orphan detection                                                                                                                                                     |
| `azure-vnet`                     | Virtual networks, subnets, and peering connections                                                                                                                                      |
| `azure-nsg`                      | Network security groups and security rules                                                                                                                                              |
| `azure-firewall`                 | Azure Firewall instances, policies, and rule collection groups                                                                                                                          |
| `azure-route-table`              | Route tables and user-defined routes                                                                                                                                                    |
| `azure-public-ip`                | Public IP addresses (Standard/Basic, Static/Dynamic)                                                                                                                                    |
| `azure-nat-gateway`              | NAT gateways for outbound connectivity                                                                                                                                                  |
| `azure-load-balancer`            | Load balancers with backend pool and health probe enumeration                                                                                                                           |
| `azure-application-gateway`      | Application gateways (read and delete)                                                                                                                                                  |
| `azure-bastion`                  | Bastion hosts for secure VM access                                                                                                                                                      |
| `azure-private-endpoint`         | Private endpoints with private DNS zone enumeration                                                                                                                                     |
| `azure-key-vault`                | Key Vault lifecycle                                                                                                                                                                     |
| `azure-sql`                      | SQL logical servers and databases                                                                                                                                                       |
| `azure-ssh-key`                  | SSH public key resources (Microsoft.Compute/sshPublicKeys) with full lifecycle                                                                                                          |
| `azure-storage-account`          | Storage accounts (Blob, File, Table, Queue), blob upload and download, legal holds, and blob data protection                                                                            |
| `azure-managed-identity`         | User-assigned managed identities                                                                                                                                                        |
| `azure-ad-user`                  | Entra ID users: directory reads and group memberships                                                                                                                                   |
| `azure-ad-group`                 | Entra ID groups: lifecycle and membership management                                                                                                                                    |
| `azure-ad-service-principal`     | Entra ID service principals: reads and credential-expiry auditing                                                                                                                       |
| `azure-ad-app-registration`      | Entra ID app registrations: reads and credential-expiry auditing                                                                                                                        |
| `azure-role-assignment`          | Azure RBAC role assignments and definitions                                                                                                                                             |
| `azure-policy`                   | Azure Policy assignments, definitions, initiatives, and compliance state                                                                                                                |
| `azure-defender`                 | Microsoft Defender for Cloud pricing, secure score, assessments, and alerts                                                                                                             |
| `azure-monitor`                  | Metric alerts, activity log alerts, action groups, and diagnostic settings                                                                                                              |
| `azure-network-watcher`          | Network Watcher instances, flow logs (VNet/subnet/NIC, with Traffic Analytics), connection monitors, and connectivity checks                                                            |
| `azure-dns`                      | DNS zones and records with full record type support                                                                                                                                     |
| `azure-devops`                   | Projects, repos, pipelines, builds, work items, service connections, variable groups, pull requests, and agent pools                                                                    |
| `azure-vwan`                     | Virtual WANs, hubs, hub connections, VPN sites, and VPN gateways                                                                                                                        |
| `azure-resource-group`           | Resource group lifecycle                                                                                                                                                                |
| `azure-topology`                 | Subscription-wide inventory, Mermaid diagrams, cost estimation, and ARM template export                                                                                                 |
| `azure-face`                     | Azure AI Vision Face REST API: detect faces, manage PersonGroups, enroll Persons (Entra objectId in userData), train, and run 1:N identify for identity-aware room workflows            |
| `azure-ai-foundry`               | Azure AI Foundry / AI Services: accounts, model deployments (create/delete), Foundry projects and connections, per-region model catalog and quota                                       |
| `azure-ai-search`                | Azure AI Search service lifecycle, the retrieval layer behind Foundry RAG agents                                                                                                        |
| `azure-cosmos`                   | Cosmos DB inventory: accounts, SQL databases, and containers (read-only)                                                                                                                |
| `azure-staticwebapp`             | Static Web Apps inventory: sites and deployment environments (read-only)                                                                                                                |
| `azure-servicebus`               | Service Bus inventory: namespaces, queues, topics, and subscriptions with message-depth attributes (read-only)                                                                          |
| `azure-eventgrid`                | Event Grid inventory: topics, system topics, and event subscriptions (read-only)                                                                                                        |
| `azure-postgres-flexible-server` | PostgreSQL Flexible Server inventory: servers, databases, and firewall rules (read-only)                                                                                                |
| `azure-recovery-services-vault`  | Recovery Services vaults, backup items and policies; vault create, vault backup properties, and VM protection enrollment                                                                |
| `azure-resource-provider`        | Resource provider registration state; register a provider namespace on the subscription                                                                                                 |
| `azure-log-analytics-workspace`  | Log Analytics workspace inventory (read-only)                                                                                                                                           |
| `azure-network-interface`        | Network interface inventory (read-only)                                                                                                                                                 |
| `azure-cost`                     | Actual billed spend and cost optimization: Cost Management queries, VM utilization evidence, network-spend auditing, orphan sweeps, and Advisor/reservation recommendations (read-only) |

## CLI or REST API

Every model accepts a `backend` global argument that decides how it talks to
Azure, and an `auth` argument that decides where its REST calls get a token. The
defaults (`backend: cli`, `auth: auto`) behave exactly as earlier releases did
for anyone with an `az login` session, so an existing definition needs no
change. I added the REST backend for hosts where the CLI is the wrong dependency
(a server, a container, an unattended schedule) and kept the CLI backend because
some environments depend on it: a corporate proxy whose CA bundle the CLI
already trusts, a sovereign or Azure Stack profile set with `az cloud set`,
Conditional Access step-up challenges the CLI handles, or a security team that
has approved the CLI and nothing else.

| Global argument | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`       | `cli`    | `cli` runs the az CLI. `api` answers the same read commands from the Azure REST APIs.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `auth`          | `auto`   | `az-cli` borrows the `az login` session's token. `client-secret` uses a service principal. `workload-identity` uses Entra workload identity federation as AKS injects it. `managed-identity` uses the host's identity (App Service, Container Apps, or a VM). `token` uses a ready Resource Manager token. `auto` means `az-cli` on the `cli` backend; on the `api` backend it picks the first source configured, in the order `token`, `client-secret`, `workload-identity`, `managed-identity` (App Service and Container Apps only), `az-cli`. |
| `cloud`         | detected | `AzureCloud`, `AzureUSGovernment` or `AzureChinaCloud`. With `az-cli` auth it follows `az cloud show`; otherwise it follows `AZURE_AUTHORITY_HOST` if set, and defaults to `AzureCloud`.                                                                                                                                                                                                                                                                                                                                                          |
| `tenantId`      | none     | Tenant for `client-secret` auth; falls back to `AZURE_TENANT_ID`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `clientId`      | none     | App ID for `client-secret`, or a user-assigned identity's client ID; falls back to `AZURE_CLIENT_ID`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `clientSecret`  | none     | Sensitive. Wire it from a vault; falls back to `AZURE_CLIENT_SECRET`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `accessToken`   | none     | Sensitive. A Resource Manager token for `token` auth; falls back to `AZURE_ACCESS_TOKEN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

A definition for a host with no CLI looks like this:

```yaml
globalArguments:
  subscriptionId: ${{ vault.get('azure', 'SUBSCRIPTION_ID') }}
  backend: api
  auth: client-secret
  tenantId: ${{ vault.get('azure', 'TENANT_ID') }}
  clientId: ${{ vault.get('azure', 'CLIENT_ID') }}
  clientSecret: ${{ vault.get('azure', 'CLIENT_SECRET') }}
```

On the `cli` backend, `auto` always means the `az login` session, so the REST
calls a CLI-backed method makes (Cost Management, Resource Graph, Microsoft
Graph) run as the same identity as its az commands, whatever `AZURE_*` variables
the host happens to carry. Set `auth` explicitly to run those REST calls as a
service principal instead. Managed identity covers App Service, Container Apps
and VMs, although `auto` only detects the first two, so a VM needs
`auth: managed-identity` set explicitly (probing the VM metadata endpoint from
every host would make each run on a laptop wait on a timeout).
`workload-identity` reads the `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_TENANT_ID`
and `AZURE_CLIENT_ID` that the AKS workload identity webhook injects.
Certificate credentials, GitHub Actions OIDC and Azure Arc's challenge-file flow
are not implemented; use `client-secret` or `az-cli` there. Outside Azure
public, set `cloud` (or `AZURE_AUTHORITY_HOST`) whenever `auth` is not `az-cli`,
because a service principal or managed identity has no CLI profile to read the
cloud from.

I verified the `az-cli` and `token` paths against a live subscription, including
a run with no az CLI reachable. The service principal, workload identity and
managed identity paths follow Microsoft's documented requests and are covered by
unit tests against fake endpoints, but I have not yet run them against a live
tenant, so treat a first run on one of those as the real test.

Tokens from a service principal, a workload or managed identity, or
`accessToken` are cached in memory per credential until five minutes before they
expire, and a request answered 401 drops the cache and retries once with a fresh
token. Tokens are only ever sent to the configured cloud's Resource Manager or
Graph host: every Resource Manager request, including each `nextLink` a list
returns, is checked against that origin, and `scope` or `resourceId` arguments
must be real Azure resource IDs. `az-cli` tokens are read from the CLI on each
call and scoped to the model's subscription, so an `az account set` takes effect
at once; the cloud from `az cloud show` is read once per run.

The `api` backend works by translating, not by duplicating the models. Every
method still builds the same az command, and on `api` the extension answers that
command with the matching ARM request and reshapes the response the way the
CLI's SDK does (lifting `properties`, adding `resourceGroup` to every object
with a resource-group ID, and applying the handful of field renames the CLI
makes), so a stored record and any CEL expression that reads it come out the
same on either backend. I took each route's ARM path and api-version from az CLI
2.88's own requests and compared the two backends' output against a live
subscription: across 91 read commands, 89 matched field for field, and the other
two differ only in fields with no REST source (`account show`'s `user` and
`isDefault`, which live in the CLI's local profile) or in a default the CLI
fills in. Two differences are deliberate. The REST output keeps ARM fields newer
than the CLI's bundled SDK, so it can be a superset, and it omits fields the CLI
would print as `null`. For the types my test subscription has no instances of
(SQL, Service Bus, Event Grid, Static Web Apps, AI Search, NAT gateways,
Bastion, Application Gateways and public DNS zones) I verified the request path
and api-version against live Azure but not the record shape, which follows the
same rules as their sibling types.

Each route pins one api-version. Where az CLI 2.88 calls a preview version and a
newer stable one exists (Cognitive Services, PostgreSQL, SQL, Service Bus, Event
Grid) I pinned the stable version instead, since Microsoft can retire a preview
90 days after its successor ships. Five routes still use a preview because no
newer stable version exists (managed identities, role definitions, public DNS
zones, action groups and diagnostic settings). If Azure ever rejects a pinned
version, in a sovereign cloud that lags behind or after a retirement, the
backend reads the supported versions from the error, retries once with the
newest stable one, and remembers it for the rest of the run. Errors from
Resource Manager include Azure's request ID, which is what Microsoft support and
the Activity Log key on.

The `api` backend covers the read methods (`list`, `get`, `sync` and the
inventory reads) of the Resource Manager types: compute, networking including
vWAN and firewall policy, storage accounts, Key Vault, managed identities,
Cosmos DB, PostgreSQL Flexible Server, SQL, Service Bus, Event Grid, Static Web
Apps, AI Search, AI Foundry, Recovery Services, Log Analytics, monitoring,
resource groups, providers, policy and Azure Monitor metrics. Writes still run
on the CLI, along with a few reads that have no route yet: the Entra types
(`az ad`), Azure DevOps, storage blob and container data-plane calls, role
assignment listing, Defender, backup items, network watcher flow logs and
connection monitors, and Event Grid subscriptions. A method that needs one of
those fails on `api` with a message naming the command and telling you to use
`backend: cli` for that model; it never falls back to the CLI on its own,
because a host that chose `api` may not have the CLI at all.

One practical gain: on az CLI 2.88, `az network route-table list` and
`az disk list` refuse to run without a resource group, so the subscription-wide
`list` of `azure-route-table` and `azure-disk` fails on the CLI backend. The
`api` backend lists across the subscription as intended.

## Dry-run by default

Every method that changes Azure, Entra ID, Azure DevOps, or Face state defaults
to `dryRun: true`. A dry run may read current state, but it sends no mutating
`az`, ARM, Graph, DevOps, or Face call. Instead it writes a `plannedChange`
record holding exactly what a live run would send: the full `az` argument vector
or the HTTP method, URL, and body. Values behind secret-bearing flags and body
keys (passwords, secrets, tokens, SAS tokens, shared keys, account keys,
connection strings) are stored as `<redacted>`, every line of a `runCommand`
script is redacted, SAS signatures (`sig=`) are scrubbed from URLs, and the
`azure-ad-user` `provision` dry run does not generate a password at all. Pass
`dryRun: false` to apply.

Destructive deletes also take `confirm` (default `false`). A live delete needs
`dryRun: false` **and** `confirm: true`; any other combination is refused before
a single call is made. A dry run of a delete ignores `confirm` and only records
the plan.

A few methods remove or replace things without being deletes. They need
`confirm: true` only on that path, and a run that does not take it needs no
confirm:

- `azure-storage-account` `legalHold` with `action: clear` (lifting an evidence
  hold). `set` and `show` are unchanged.
- `azure-storage-account` `uploadBlob` with `overwrite: true` when the blob
  already exists (checked with a read first). A fresh upload needs no confirm.
- `azure-monitor` `setDiagnosticSetting` when a setting of that name already
  exists, because converging it replaces that setting in place (a single
  create-or-update PUT; nothing is deleted first).
- `azure-vnet` `updateSubnet` when `nsgName` or `routeTableName` is `""`
  (detaching it). Attaching needs no confirm.
- `azure-nsg` `applyRuleSet` when `pruneUndeclared` would delete at least one
  undeclared rule.
- `azure-storage-account` `setBlobDataProtection` when it would turn off blob
  versioning, blob soft delete, or container soft delete.
- `azure-recovery-services-vault` `create` with `immutabilityState: Locked`, or
  with `Disabled` on an existing vault whose immutability is on, and
  `setBackupProperties` with `softDeleteState: AlwaysOn` (irreversible),
  `Disable`, or a shorter soft-delete retention than the vault has now. When the
  vault does not report its current retention, any requested
  `softDeleteRetentionDays` counts as a possible reduction and needs confirm, so
  a workflow that always passes a retention must also pass `confirm` for such
  vaults; a read that fails for another reason stops the method.
- `azure-key-vault` `create` with `enablePurgeProtection` (irreversible).
- `azure-vnet` `updateSubnet` when it would replace an attached NSG or route
  table with a different one (read first).
- `azure-network-watcher` `setFlowLog` with `enabled: false` (turning logging
  off), or when it would drop Traffic Analytics from an existing flow log or
  shorten its retention (read first).
- `azure-vwan` `setVpnGatewayScaleUnit` when it would change the scale unit
  (connections drop while the gateway rescales), and
  `azure-ad-service-principal` `restartSynchronizationJob` with
  `resetScope: Full` (the default).
- `azure-defender` `setPricing` to the `Free` tier, and `azure-policy`
  `createAssignment` with `enforcementMode: DoNotEnforce` (both reduce
  protection).

Where the method must read first to know (uploadBlob, setDiagnosticSetting,
applyRuleSet), it refuses after that read and before any write.

The following creates read the resource first and converge on it rather than
overwriting it:

- `azure-vm` `create`
- `azure-firewall` `create`, `createPolicy`, `createRuleCollectionGroup`
- `azure-nsg` `create`, `createRule`
- `azure-vnet` `create`, `createSubnet`, `createPeering`
- `azure-vwan` `create`, `createHub`, `createHubConnection`, `createVpnSite`
- `azure-route-table` `create`, `createRoute`
- `create` on `azure-nat-gateway`, `azure-load-balancer`, `azure-public-ip`,
  `azure-private-endpoint`, `azure-bastion`, `azure-disk`, `azure-ssh-key`,
  `azure-key-vault`, `azure-resource-group` and `azure-storage-account`
- `azure-managed-identity` `create`, `createFederatedCredential`
- `azure-sql` `createServer`, `createDatabase`
- `azure-dns` `createZone`, and `createRecord` for CNAME

For these methods: if the resource is absent, the method creates it. If it
exists and every field you supplied matches, nothing is sent and the existing
resource is recorded. Only fields you pass are compared; a field you leave out
is not compared even when it has a default on create (SKU, tier, kind, VM size),
so a bare re-run against a Premium or GRS resource converges instead of planning
a downgrade. Tags are compared only on the keys you declare, and not at all when
you declare none. If the resource exists and differs, these methods do not send
the create again, because a create-or-update PUT would reset child configuration
it does not carry (routes, rules, pools, probes, hub connections, access
policies, network ACLs, IP configurations). Instead only the differing fields
are applied through the resource's own `update` command (tags with
`--set tags.<key>=<value> --force-string`; a tag key containing a dot is
refused), with the current state and the field-by-field diff in the plan, and a
live run needs `confirm: true`. A difference no update command can apply in
place (a location, an address prefix, a VM image or size, a public key, a
storage account kind, a remote VNet) is refused: the dry run records the refusal
with no calls, and a live run fails before sending anything. If the read fails
for any reason other than "not found" (a permissions error, throttling, a
missing resource group), the method stops before writing anything.

`azure-vm` `create` against an existing VM compares the location, the admin
username, the image (the publisher, offer and SKU of a marketplace URN, or a
custom image id), and, when supplied, the size, OS disk size, the sorted data
disk sizes and the declared tag keys. Image aliases such as `Ubuntu2204` are not
compared, because the alias table changes between az versions; pass a full URN
to have the image checked. When any of `vnetName`, `subnetName`, `nsgName` or
`publicIpAddress` is supplied, it also reads the VM's primary NIC and compares
its subnet, NSG and public IP. A value starting with `/` is a full ARM id and is
compared with the NIC's full id (ignoring case); anything else is compared by
name, and a declared `vnetName` must also be in the VM's resource group unless
`subnetName` is a full id, so a same-named VNet elsewhere does not match. An
empty `publicIpAddress` or `nsgName` means none (and is passed to `az vm create`
as such). If the VM has no readable primary NIC, a declared network argument is
refused. On create, `subnetName` is either a name, which requires `vnetName` (a
VNet in the VM's resource group, sent as `--vnet-name`), or a full subnet id, in
which case `az` takes the VNet from the id and `--vnet-name` is not sent even
when `vnetName` is given. `vnetName` without `subnetName` is rejected, because
`az vm create` would treat the VNet as new and could re-PUT an existing one. A
differing declared tag is updated with `az vm update` (needs confirm); any other
difference is refused with nothing sent (use `resize` for a size change). The
admin password and SSH key are never compared or stored.

Other create methods (for example DNS records other than CNAME, AI Foundry
deployments, AI Search services, DevOps work items) keep their own documented
behaviour and are not covered by this rule.

`azure-devops` `createProject` and `createRepo` also read first, but only by
name: an existing project or repository is returned unchanged, without comparing
its settings, and nothing is sent.

The `azure-devops` methods that fan out over many items
(`addProjectsToGroupRules`, `addProjectsToUserEntitlement`,
`addUserEntitlements`, `rollupParentStates`, `applyWorkItemPlan`) record every
per-item outcome along with `complete` and `failed` fields, and a live run in
which any item failed writes that record and then fails. `applyWorkItemPlan`
takes `allowPartialFailure: true` for callers that report failed entries
themselves. The `addProjectsToGroupRules` dry run sends nothing to Azure DevOps,
not even a server-side preview.

The table below lists every gated method by model, and marks the ones that also
need `confirm: true` to run live.

| Model                           | Gated methods (`[confirm]` = also needs `confirm: true` to run live)                                                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `azure-vm`                      | create, delete [confirm], start, stop, deallocate, restart, resize, runCommand, assignIdentity                                                                                                                                                             |
| `azure-disk`                    | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-vnet`                    | create, delete [confirm], createSubnet, updateSubnet, deleteSubnet [confirm], createPeering, deletePeering [confirm]                                                                                                                                       |
| `azure-nsg`                     | create, delete [confirm], createRule, updateRule, deleteRule [confirm], applyRuleSet                                                                                                                                                                       |
| `azure-firewall`                | create, delete [confirm], createPolicy, createRuleCollectionGroup, deleteRuleCollectionGroup [confirm], addFilterCollection, addNatCollection, addRule, removeRule [confirm], removeCollection [confirm]                                                   |
| `azure-route-table`             | create, delete [confirm], createRoute, updateRoute, deleteRoute [confirm]                                                                                                                                                                                  |
| `azure-public-ip`               | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-nat-gateway`             | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-load-balancer`           | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-application-gateway`     | delete [confirm]                                                                                                                                                                                                                                           |
| `azure-bastion`                 | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-private-endpoint`        | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-key-vault`               | create (confirm for purge protection), delete [confirm]                                                                                                                                                                                                    |
| `azure-sql`                     | createServer, deleteServer [confirm], createDatabase, deleteDatabase [confirm]                                                                                                                                                                             |
| `azure-ssh-key`                 | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-storage-account`         | create, delete [confirm], uploadBlob, grantUpload, legalHold (set and clear; show stays a read), setBlobDataProtection (confirm when disabling)                                                                                                            |
| `azure-managed-identity`        | create, update, delete [confirm], createFederatedCredential, deleteFederatedCredential [confirm]                                                                                                                                                           |
| `azure-ad-user`                 | provision                                                                                                                                                                                                                                                  |
| `azure-ad-group`                | create, update, delete [confirm], addMember, removeMember [confirm]                                                                                                                                                                                        |
| `azure-ad-service-principal`    | addSynchronizationAttribute, addSynchronizationAttributeMapping, restartSynchronizationJob                                                                                                                                                                 |
| `azure-role-assignment`         | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-policy`                  | createAssignment (confirm for DoNotEnforce), deleteAssignment [confirm]                                                                                                                                                                                    |
| `azure-defender`                | setPricing (confirm for the Free tier)                                                                                                                                                                                                                     |
| `azure-monitor`                 | setDiagnosticSetting                                                                                                                                                                                                                                       |
| `azure-network-watcher`         | setFlowLog (confirm when disabling, dropping Traffic Analytics, or shortening retention), checkConnectivity (the connectivity test can install the Network Watcher agent extension on the source VM)                                                       |
| `azure-dns`                     | createZone, deleteZone [confirm], createRecord, deleteRecord [confirm], deleteRecordSet [confirm]                                                                                                                                                          |
| `azure-devops`                  | createProject, createRepo, deleteRepo [confirm], runPipeline, createWorkItem, updateWorkItem, rollupParentStates, createPullRequests, addProjectGroupMember, addProjectsToGroupRules, addProjectsToUserEntitlement, addUserEntitlements, applyWorkItemPlan |
| `azure-vwan`                    | create, delete [confirm], createHub, deleteHub [confirm], createHubConnection, deleteHubConnection [confirm], createVpnSite, deleteVpnSite [confirm], setVpnGatewayScaleUnit                                                                               |
| `azure-resource-group`          | create, delete [confirm]                                                                                                                                                                                                                                   |
| `azure-resource-provider`       | register                                                                                                                                                                                                                                                   |
| `azure-recovery-services-vault` | create (confirm for Locked immutability, or Disabled on a vault whose immutability is on), setBackupProperties (confirm for AlwaysOn or Disable soft delete, or a shorter or unreadable current retention), enableProtection                               |
| `azure-face`                    | createPersonGroup, deletePersonGroup [confirm], addPerson, addPersonFace, trainPersonGroup                                                                                                                                                                 |
| `azure-ai-foundry`              | createDeployment, deleteDeployment [confirm]                                                                                                                                                                                                               |
| `azure-ai-search`               | create, delete [confirm]                                                                                                                                                                                                                                   |

Every other method only reads. In a workflow step, pass `dryRun: false` (plus
`confirm: true` for a delete) in the step's `inputs` to apply; from the CLI,
`--input dryRun=false --input confirm=true`.

## No `@file` arguments

The Azure CLI replaces any argument that starts with `@` (or whose part after
its first `=` does) with the contents of the file it names, and `@-` with stdin.
I don't want a value passed into one of these methods to make az read a local
file into a request, so every az call refuses such an argument before az starts,
and a dry run refuses it the same way when it builds the plan. The error names
the flag rather than echoing the value. These forms are refused:

- a value that starts with `@`, such as a password, tag value, TXT record or
  description
- a value with `@` right after its first `=`, such as a `k=@v` tag or field
- compact WIQL macros in a query or field value, such as
  `[System.AssignedTo]=@Me` or `[System.ChangedDate]>=@today`; write them with a
  space instead (`= @Me`, `>= @today`), which WIQL accepts and az leaves alone

The one exception is `azure-vm` runCommand's script lines, since PowerShell
(`$h=@{...}`) and batch (`@echo off`) put `@` there legitimately. Separately,
azure-policy createAssignment only accepts `params` as a JSON object, because az
reads a dict-typed value that names an existing file.

## Method Reference

Each model type's methods are listed below in the same order as the Models
table. Every method that changes state follows the gating described under
[Dry-run by default](#dry-run-by-default), and where a type has behaviour a
one-line description cannot carry (a pre-flight check, a convergence rule, a
cost trap), I explain it in prose around its table.

### azure-vm

The VM model covers the full lifecycle from `create` through `deallocate` and
`delete`, along with remote command execution through the Azure VM agent and
size enumeration per region. `create` converges on an existing VM rather than
overwriting it, as described under [Dry-run by default](#dry-run-by-default).

| Method            | Description                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `list`            | List all VMs in a resource group or subscription                                                             |
| `get`             | Get a VM by name                                                                                             |
| `sync`            | Refresh stored state without making changes                                                                  |
| `getInstanceView` | Get power state, agent status, and platform fault domain                                                     |
| `create`          | Create a VM with image, size, networking, and OS configuration; converges on an existing VM (see above)      |
| `delete`          | Delete a VM                                                                                                  |
| `start`           | Start a stopped or deallocated VM                                                                            |
| `stop`            | Stop (power off) a VM without deallocating                                                                   |
| `deallocate`      | Deallocate a VM to stop billing for compute, or hibernate it (`hibernate: true`) to preserve in-memory state |
| `restart`         | Restart a running VM                                                                                         |
| `resize`          | Change VM size (SKU)                                                                                         |
| `listSizes`       | List available VM sizes for a region                                                                         |
| `runCommand`      | Execute a command on the VM via the Azure agent; output is stored as a `runCommandResult` record             |
| `assignIdentity`  | Enable the VM's system-assigned managed identity (idempotent; grants no roles)                               |

### azure-disk

Managed disk lifecycle, plus `listOrphaned`, which finds disks not attached to
any VM so they can be reviewed before they keep billing unnoticed.

| Method         | Description                                            |
| -------------- | ------------------------------------------------------ |
| `list`         | List managed disks in a resource group or subscription |
| `get`          | Get a managed disk by name                             |
| `sync`         | Refresh stored state without making changes            |
| `listOrphaned` | List disks not attached to any VM                      |
| `create`       | Create a managed disk                                  |
| `delete`       | Delete a managed disk                                  |

### azure-vnet

Virtual networks along with their subnets and peering connections. `create`,
`createSubnet` and `createPeering` converge on existing resources, and
`updateSubnet` needs `confirm: true` when it would detach an NSG or route table
or replace an attached one with a different one.

| Method          | Description                                           |
| --------------- | ----------------------------------------------------- |
| `list`          | List VNets in a resource group or subscription        |
| `get`           | Get a VNet by name                                    |
| `sync`          | Refresh stored state without making changes           |
| `create`        | Create a VNet with address space and optional subnets |
| `delete`        | Delete a VNet                                         |
| `listSubnets`   | List subnets in a VNet                                |
| `getSubnet`     | Get a subnet by name                                  |
| `createSubnet`  | Create a subnet with address prefix                   |
| `updateSubnet`  | Update a subnet's properties                          |
| `deleteSubnet`  | Delete a subnet                                       |
| `listPeerings`  | List VNet peering connections                         |
| `createPeering` | Create a peering connection to another VNet           |
| `deletePeering` | Delete a peering connection                           |

### azure-nsg

Network security groups and their rules. `applyRuleSet` is the declarative path:
it converges an NSG on a declared rule set, orders creates and updates so a
reused priority never collides, and needs `confirm: true` only when
`pruneUndeclared` would delete at least one undeclared rule.

| Method         | Description                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `list`         | List NSGs in a resource group or subscription                                                                              |
| `get`          | Get an NSG by name                                                                                                         |
| `sync`         | Refresh stored state without making changes                                                                                |
| `create`       | Create an NSG                                                                                                              |
| `delete`       | Delete an NSG                                                                                                              |
| `listRules`    | List security rules in an NSG                                                                                              |
| `getRule`      | Get a security rule by name                                                                                                |
| `createRule`   | Create a security rule with priority, direction, protocol, and port ranges                                                 |
| `updateRule`   | Update an existing security rule                                                                                           |
| `deleteRule`   | Delete a security rule                                                                                                     |
| `applyRuleSet` | Converge an NSG on a declared rule set: create, update and (optionally) prune, ordered so a reused priority never collides |

### azure-firewall

`create` builds a Standard or Premium firewall with one IP configuration
(`<name>-ipconfig`) on the VNet's `AzureFirewallSubnet` and the given public IP.
Basic firewalls are not offered: a Basic firewall also needs a management IP
configuration (an `AzureFirewallManagementSubnet` and a second public IP), which
this model does not create. `createPolicy` accepts the Basic tier.

| Method                      | Description                                                      |
| --------------------------- | ---------------------------------------------------------------- |
| `list`                      | List firewalls in a resource group or subscription               |
| `get`                       | Get a firewall by name                                           |
| `sync`                      | Refresh stored state without making changes                      |
| `create`                    | Create an Azure Firewall                                         |
| `delete`                    | Delete an Azure Firewall                                         |
| `listPolicies`              | List firewall policies                                           |
| `getPolicy`                 | Get a firewall policy by name                                    |
| `syncPolicy`                | Refresh stored state of a firewall policy                        |
| `listRuleCollectionGroups`  | List rule collection groups in a policy                          |
| `getRuleCollectionGroup`    | Get a single rule collection group                               |
| `createPolicy`              | Create a firewall policy                                         |
| `createRuleCollectionGroup` | Create a rule collection group in a policy                       |
| `deleteRuleCollectionGroup` | Delete a rule collection group                                   |
| `addFilterCollection`       | Add a filter (network or application) rule collection to a group |
| `addNatCollection`          | Add a DNAT rule collection to a group                            |
| `addRule`                   | Add a rule to an existing collection                             |
| `removeRule`                | Remove a rule from a collection                                  |
| `removeCollection`          | Remove a rule collection from a group                            |

### azure-route-table

Route tables and the user-defined routes inside them, with `create` and
`createRoute` reading first and converging on what already exists.

| Method        | Description                                           |
| ------------- | ----------------------------------------------------- |
| `list`        | List route tables in a resource group or subscription |
| `get`         | Get a route table by name                             |
| `sync`        | Refresh stored state without making changes           |
| `create`      | Create a route table                                  |
| `delete`      | Delete a route table                                  |
| `listRoutes`  | List routes in a route table                          |
| `createRoute` | Create a user-defined route                           |
| `updateRoute` | Update an existing route                              |
| `deleteRoute` | Delete a route                                        |

### azure-public-ip

Public IP addresses in either SKU (Standard or Basic) and either allocation
method (Static or Dynamic).

| Method   | Description                                         |
| -------- | --------------------------------------------------- |
| `list`   | List public IPs in a resource group or subscription |
| `get`    | Get a public IP by name                             |
| `sync`   | Refresh stored state without making changes         |
| `create` | Create a public IP address                          |
| `delete` | Delete a public IP address                          |

### azure-nat-gateway

NAT gateways for outbound connectivity, with `create` reading first and
converging on an existing gateway.

| Method   | Description                                           |
| -------- | ----------------------------------------------------- |
| `list`   | List NAT gateways in a resource group or subscription |
| `get`    | Get a NAT gateway by name                             |
| `sync`   | Refresh stored state without making changes           |
| `create` | Create a NAT gateway                                  |
| `delete` | Delete a NAT gateway                                  |

### azure-load-balancer

Load balancer lifecycle, with read access to each load balancer's backend
address pools and health probes.

| Method             | Description                                             |
| ------------------ | ------------------------------------------------------- |
| `list`             | List load balancers in a resource group or subscription |
| `get`              | Get a load balancer by name                             |
| `sync`             | Refresh stored state without making changes             |
| `create`           | Create a load balancer                                  |
| `delete`           | Delete a load balancer                                  |
| `listBackendPools` | List backend address pools                              |
| `listProbes`       | List health probes                                      |

### azure-application-gateway

Application gateways are covered for reads and delete only; this model does not
create or reconfigure them.

| Method   | Description                                                   |
| -------- | ------------------------------------------------------------- |
| `list`   | List application gateways in a resource group or subscription |
| `get`    | Get an application gateway by name                            |
| `sync`   | Refresh stored state without making changes                   |
| `delete` | Delete an application gateway                                 |

### azure-bastion

Bastion hosts for secure VM access. `create` requires an `AzureBastionSubnet` in
the target VNet.

| Method   | Description                                         |
| -------- | --------------------------------------------------- |
| `list`   | List Bastion hosts in the subscription              |
| `get`    | Get a Bastion host by name                          |
| `sync`   | Refresh stored state without making changes         |
| `create` | Create a Bastion host (requires AzureBastionSubnet) |
| `delete` | Delete a Bastion host                               |

### azure-private-endpoint

Private endpoints to Azure services, plus `listPrivateDnsZones`, which lists the
private DNS zones linked to an endpoint so name resolution can be checked
alongside the endpoint itself.

| Method                | Description                                                |
| --------------------- | ---------------------------------------------------------- |
| `list`                | List private endpoints in a resource group or subscription |
| `get`                 | Get a private endpoint by name                             |
| `sync`                | Refresh stored state without making changes                |
| `create`              | Create a private endpoint to a service                     |
| `delete`              | Delete a private endpoint                                  |
| `listPrivateDnsZones` | List private DNS zones linked to the endpoint              |

### azure-key-vault

Key Vault lifecycle. Soft delete is always on, and enabling purge protection on
`create` needs `confirm: true` because it is irreversible.

| Method   | Description                                                                   |
| -------- | ----------------------------------------------------------------------------- |
| `list`   | List Key Vaults in a resource group or subscription                           |
| `get`    | Get a Key Vault by name                                                       |
| `sync`   | Refresh stored state without making changes                                   |
| `create` | Create a Key Vault (soft delete is always on; purge protection needs confirm) |
| `delete` | Delete a Key Vault (soft delete aware)                                        |

### azure-sql

SQL logical servers and the databases on them. `deleteServer` removes the server
together with every database on it, so it carries the same `confirm` gate as
every other delete.

| Method           | Description                                                  |
| ---------------- | ------------------------------------------------------------ |
| `listServers`    | List SQL logical servers in a resource group or subscription |
| `getServer`      | Get a SQL server by name                                     |
| `syncServer`     | Refresh stored state of a SQL server                         |
| `createServer`   | Create a SQL logical server with admin credentials           |
| `deleteServer`   | Delete a SQL server and all its databases                    |
| `listDatabases`  | List databases on a SQL server                               |
| `getDatabase`    | Get a database by name                                       |
| `syncDatabase`   | Refresh stored state of a database                           |
| `createDatabase` | Create a database with SKU and max size                      |
| `deleteDatabase` | Delete a database                                            |

### azure-ssh-key

This model wraps SSH public key resources (`Microsoft.Compute/sshPublicKeys`)
through `az sshkey`, so VM provisioning can reference a centrally-managed key by
ID.

| Method   | Description                                                           |
| -------- | --------------------------------------------------------------------- |
| `list`   | List all SSH public keys in a resource group or subscription          |
| `get`    | Get a single SSH public key by name                                   |
| `sync`   | Refresh stored state without making changes                           |
| `create` | Create a new SSH public key resource with supplied public-key content |
| `delete` | Delete an SSH public key resource                                     |

### azure-storage-account

Storage accounts, plus the blob operations that sit around them: listing
containers and blobs as the signed-in principal rather than with an account key,
uploading and downloading blobs, issuing a short-lived user-delegation SAS for
uploads, managing container legal holds, and reading or setting blob data
protection.

| Method                     | Description                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `list`                     | List storage accounts in a resource group or subscription                                                        |
| `get`                      | Get a storage account by name                                                                                    |
| `sync`                     | Refresh stored state without making changes                                                                      |
| `create`                   | Create a storage account with SKU and kind                                                                       |
| `listContainers`           | List blob containers in an account (signed-in principal, no account key)                                         |
| `listBlobs`                | List blobs in a container, optionally by prefix                                                                  |
| `uploadBlob`               | Upload a local file as a blob (needs Storage Blob Data Contributor)                                              |
| `grantUpload`              | Ensure a private container and issue a short-lived create+write user-delegation SAS, stored as a sensitive field |
| `legalHold`                | Set, clear, or show a container legal hold                                                                       |
| `downloadBlob`             | Download a blob to a local file and record its SHA256                                                            |
| `getBlobServiceProperties` | Read blob recovery settings: versioning, blob and container soft delete, change feed, point-in-time restore      |
| `setBlobDataProtection`    | Turn blob versioning and blob/container soft delete on or off; dry run by default                                |
| `delete`                   | Delete a storage account                                                                                         |

`setBlobDataProtection` is guarded by a `live` `subscription-access` pre-flight
check that confirms the active az session can read the target subscription (skip
with `--skip-check-label live`).

### azure-managed-identity

This model covers workload identity federation as well as identity lifecycle:
federated credentials let GitHub Actions, Kubernetes, or any OIDC issuer
exchange its own token for the identity, so no secret is stored anywhere.
`createFederatedCredential` matches the incoming token by exact `subject` or, on
az CLI 2.87+, by a preview wildcard `claimsMatchingExpression` (exactly one of
the two). It reads first: an identical credential is left alone, and one whose
issuer, subject, expression or audiences differ is changed in place only with
`confirm: true`, because that re-points who can act as the identity.

| Method                      | Description                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `list`                      | List user-assigned managed identities in a resource group or subscription                                                          |
| `get`                       | Get a managed identity by name                                                                                                     |
| `sync`                      | Refresh stored state without making changes                                                                                        |
| `create`                    | Create a user-assigned managed identity                                                                                            |
| `update`                    | Replace the tags on a managed identity (az CLI 2.87+)                                                                              |
| `delete`                    | Delete a managed identity                                                                                                          |
| `listFederatedCredentials`  | List federated identity credentials on an identity                                                                                 |
| `createFederatedCredential` | Add a federated credential (issuer + subject or claims-matching expression); converges, and changing an existing one needs confirm |
| `deleteFederatedCredential` | Remove a federated credential; idempotent                                                                                          |

### azure-ad-user

This model is tenant-scoped (Entra ID): it authenticates through the active
`az login` session and takes no subscription. It is mostly reads, plus one
security-conscious write, `provision`.

| Method                | Description                                                                                                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`                | List users, optionally narrowed by an OData `$filter`                                                                                                                                                                                                                                                                     |
| `get`                 | Get a user by UPN or object id                                                                                                                                                                                                                                                                                            |
| `sync`                | Refresh stored state without making changes                                                                                                                                                                                                                                                                               |
| `listWithManagers`    | Sweep the directory once and record every user with their manager flattened onto the record                                                                                                                                                                                                                               |
| `getMemberGroups`     | List the groups a user belongs to (access review)                                                                                                                                                                                                                                                                         |
| `listSignIns`         | List a user's interactive and non-interactive sign-ins for a window, with a per-IP rollup (needs AuditLog.Read.All, Entra ID P1/P2)                                                                                                                                                                                       |
| `auditDirectoryRoles` | Resolve effective directory roles for one or more principals, including roles inherited through role-assignable groups                                                                                                                                                                                                    |
| `provision`           | Create a user from non-secret fields via Microsoft Graph. A single-use temp password is generated in-process, sent in the request body (never in argv), set with force-change-on-next-sign-in, then discarded; it is never an input, and it is never returned, logged, persisted, or vaulted. The method persists nothing |

`provision` is the deliberate inverse of credential-bearing
service-principal/app creation: a person's temp password is ephemeral, so
nothing is kept; a service principal's minted secret is long-lived, so it would
be captured into a vault. It is guarded by a `live` `directory-access`
pre-flight check (skip with `--skip-check-label live`).

### azure-ad-group

This model is tenant-scoped (Entra ID). Membership writes
(`addMember`/`removeMember`) and group lifecycle (`create`/`delete`) touch live
directory state, and adding a member can grant access through group-based RBAC.

| Method         | Description                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`         | List groups, optionally narrowed by an OData `$filter`                                                                                      |
| `get`          | Get a group by object id or display name                                                                                                    |
| `sync`         | Refresh stored state without making changes                                                                                                 |
| `listMembers`  | List the member principals of a group                                                                                                       |
| `addMember`    | Add a user, group, or service principal to a group                                                                                          |
| `removeMember` | Remove a principal from a group                                                                                                             |
| `create`       | Create a new group                                                                                                                          |
| `update`       | Patch group properties through Microsoft Graph (chiefly `securityEnabled`, so Azure RBAC honours a Microsoft 365 group); dry run by default |
| `delete`       | Delete a group                                                                                                                              |

### azure-ad-service-principal

This model is also tenant-scoped (Entra ID). I left `create-for-rbac` out
because it emits secret material, and the provisioning-schema writes default to
`dryRun: true`. `listCredentials` surfaces credential `endDateTime` for expiry
auditing, and secret values are never returned by Graph.

| Method                               | Description                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `list`                               | List service principals (require one of all/displayName/filter/spn)                                          |
| `get`                                | Get a service principal by appId or object id                                                                |
| `sync`                               | Refresh stored state without making changes                                                                  |
| `listCredentials`                    | List password/certificate credential metadata for expiry auditing                                            |
| `listOwners`                         | List the owners of a service principal                                                                       |
| `listAppRoleAssignments`             | List principals (users/groups) assigned an app role; this is the source of truth for who actually has access |
| `listSynchronizationJobs`            | List SCIM provisioning synchronization jobs configured on the service principal                              |
| `getSynchronizationSchema`           | Read a provisioning job's schema: directories, attributes, and mapping rules                                 |
| `addSynchronizationAttribute`        | Add an attribute to a directory object in the job schema (idempotent; dry run by default)                    |
| `addSynchronizationAttributeMapping` | Add a direct source-to-target attribute mapping (idempotent; dry run by default)                             |
| `restartSynchronizationJob`          | Restart a provisioning job, clearing its watermark (dry run by default)                                      |

The three synchronization write methods are guarded by a `live` `graph-access`
pre-flight check that confirms the active az session can obtain a Microsoft
Graph token (skip with `--skip-check-label live`).

### azure-ad-app-registration

This model is tenant-scoped (Entra ID) and read-only. `listCredentials` is the
primary tool for catching expiring app secrets before they break an integration,
and secret values are never returned by Graph.

| Method            | Description                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `list`            | List app registrations, optionally narrowed by displayName or `$filter` |
| `get`             | Get an app registration by appId or object id                           |
| `sync`            | Refresh stored state without making changes                             |
| `listCredentials` | List password/certificate credential metadata for expiry auditing       |
| `listOwners`      | List the owners of an app registration                                  |

### azure-role-assignment

This model is the direct complement to `azure-managed-identity`, since granting
an identity access to a Key Vault, Storage account, or resource group is a role
assignment. Mutations change who can do what, so verify principal, role, and
scope first. On az CLI 2.87+ `list` also returns assignments inherited from
management groups, and `fillPrincipalName: false` /
`fillRoleDefinitionName: false` skip the per-row Graph and ARM name lookups for
fast bulk audits.

| Method                | Description                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `list`                | List role assignments at the subscription, a resource group, or an explicit scope        |
| `listDenyAssignments` | List deny assignments, the Azure-managed blocks that override any role grant (read-only) |
| `create`              | Grant a principal a role at a scope                                                      |
| `delete`              | Revoke a role assignment by its fully-qualified id                                       |
| `listDefinitions`     | List role definitions (optionally custom-only)                                           |
| `getDefinition`       | Get a role definition by role name (e.g. Contributor)                                    |

### azure-policy

Governance through Azure Policy: assignments, definitions, initiatives, and
compliance state. Assignment mutations change enforcement, and a Deny-mode
assignment can block resource operations.

| Method                | Description                                                             |
| --------------------- | ----------------------------------------------------------------------- |
| `listAssignments`     | List policy assignments at the subscription or a resource group         |
| `getAssignment`       | Get a policy assignment by name                                         |
| `createAssignment`    | Assign a policy or initiative at a scope                                |
| `deleteAssignment`    | Remove a policy assignment by name                                      |
| `listDefinitions`     | List policy definitions (use `customOnly` to skip the built-in catalog) |
| `getDefinition`       | Get a policy definition by name                                         |
| `listSetDefinitions`  | List policy initiatives (set definitions)                               |
| `summarizeCompliance` | Summarize compliance state across a scope via Policy Insights           |

### azure-defender

This model reads Microsoft Defender for Cloud posture and detections.
`setPricing` changes billing and protection coverage, which is why moving a plan
to the Free tier needs `confirm: true`.

| Method                    | Description                                            |
| ------------------------- | ------------------------------------------------------ |
| `listPricing`             | List Defender plans (Free/Standard) per resource type  |
| `setPricing`              | Set a Defender plan's tier for a resource type         |
| `listSecureScores`        | List Defender for Cloud secure scores                  |
| `listSecureScoreControls` | List the per-control breakdown behind the secure score |
| `listAssessments`         | List security assessments (recommendations)            |
| `listAlerts`              | List active security alerts (detections)               |

### azure-monitor

Azure Monitor alerting and diagnostics: metric alerts, activity log alerts,
action groups, and the diagnostic settings that decide whether a resource's logs
go anywhere at all.

| Method                  | Description                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `listMetricAlerts`      | List metric alerts in a resource group or subscription                                           |
| `listActivityLogAlerts` | List activity log alerts in a resource group or subscription                                     |
| `listActionGroups`      | List action groups in a resource group or subscription                                           |
| `getDiagnosticSettings` | Get diagnostic settings for a specific resource                                                  |
| `setDiagnosticSetting`  | Create or converge a diagnostic setting shipping a resource's logs to Log Analytics (idempotent) |

`setDiagnosticSetting` defaults to resource-specific (`Dedicated`) mode, which
lands rows in per-category tables such as `AZFWNetworkRule` instead of the
legacy catch-all `AzureDiagnostics` table, which is cheaper to ingest and far
easier to query. Worth checking on anything expensive: a resource with no
diagnostic setting emits nothing at all. Platform metrics still report that a
firewall is evaluating rules, but without a diagnostic setting there is no
record of what was allowed or denied, which means no incident investigation, no
audit evidence, and no way to tune a policy from denies you never captured.

### azure-network-watcher

Network Watcher instances, flow logs, connection monitors, and on-demand
connectivity checks. `checkConnectivity` is gated like a write because the test
can install the Network Watcher agent extension on the source VM.

| Method                   | Description                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `list`                   | List Network Watcher instances in the subscription                                         |
| `listFlowLogs`           | List NSG flow logs for a Network Watcher                                                   |
| `listConnectionMonitors` | List connection monitors for a Network Watcher                                             |
| `checkConnectivity`      | Test connectivity from a source VM to a destination endpoint                               |
| `setFlowLog`             | Create or converge a flow log on a VNet, subnet, or NIC, optionally with Traffic Analytics |

Flow logs are the only record of which 5-tuples actually crossed the network.
NSG and firewall rules state what is _permitted_, never what is _used_, so they
cannot tell you whether a rule is load-bearing or dead, which makes them a poor
basis for planning a change to the traffic path.

`setFlowLog` derives the correct CLI flag from the target's resource ID, and you
should **target a virtual network, not an NSG**: Azure blocked creation of new
NSG flow logs on 2025-06-30 ahead of their 2027-09-30 retirement, and VNet flow
logs supersede them with broader coverage. Existing NSG flow logs keep working
until retirement. The flow log, its storage account, and any Traffic Analytics
workspace must all sit in the same region as the target. Traffic Analytics
accepts a 10- or 60-minute interval; 10 costs materially more.

### azure-dns

DNS zones and their records, with enum-validated record types. `createZone`, and
`createRecord` for CNAME, read first and converge on what already exists, while
other record types keep their own create behaviour.

| Method            | Description                                                          |
| ----------------- | -------------------------------------------------------------------- |
| `listZones`       | List DNS zones in a resource group or subscription                   |
| `getZone`         | Get a DNS zone by name                                               |
| `createZone`      | Create a DNS zone                                                    |
| `deleteZone`      | Delete a DNS zone                                                    |
| `syncZone`        | Refresh stored state of a DNS zone                                   |
| `listRecords`     | List all records in a DNS zone                                       |
| `getRecord`       | Get a single DNS record (enum-validated record type)                 |
| `createRecord`    | Add a record to a record set (A, AAAA, CNAME, MX, TXT, NS, SRV, PTR) |
| `deleteRecord`    | Remove a record from a record set                                    |
| `deleteRecordSet` | Delete an entire record set                                          |
| `exportZone`      | Export a DNS zone to a file                                          |

### azure-devops

The DevOps model covers projects, repos, pipelines, builds, and work items, plus
the organization-level pieces (service connections, variable groups, pull
requests, agent pools, security groups, group rules and user entitlements) that
come up once the workflows managing infrastructure also manage the project that
deploys it. The fan-out methods record per-item outcomes as described under
[Dry-run by default](#dry-run-by-default).

| Method                         | Description                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `listProjects`                 | List all projects in the organization                                                                                                |
| `getProject`                   | Get a project by name                                                                                                                |
| `createProject`                | Create a project                                                                                                                     |
| `listRepos`                    | List repositories in a project                                                                                                       |
| `getRepo`                      | Get a repository by name                                                                                                             |
| `createRepo`                   | Create a repository                                                                                                                  |
| `deleteRepo`                   | Delete a repository                                                                                                                  |
| `listPipelines`                | List pipelines in a project                                                                                                          |
| `getPipeline`                  | Get a pipeline by name                                                                                                               |
| `runPipeline`                  | Trigger a pipeline run                                                                                                               |
| `listBuilds`                   | List builds in a project                                                                                                             |
| `getBuild`                     | Get a build by ID                                                                                                                    |
| `listWorkItems`                | List work items in a project                                                                                                         |
| `getWorkItem`                  | Get a work item by ID                                                                                                                |
| `createWorkItem`               | Create a work item                                                                                                                   |
| `updateWorkItem`               | Update a work item                                                                                                                   |
| `listServiceConnections`       | List service connections (service endpoints) in a project                                                                            |
| `getServiceConnection`         | Get a service connection by id                                                                                                       |
| `listVariableGroups`           | List pipeline variable groups in a project (paged; secret values stored as `<redacted>`)                                             |
| `getVariableGroup`             | Get a variable group by id                                                                                                           |
| `listPullRequests`             | List pull requests across a project or one repository                                                                                |
| `getPullRequest`               | Get a pull request by id                                                                                                             |
| `listAgentPools`               | List the organization's agent pools                                                                                                  |
| `createPullRequests`           | Open one or more pull requests in one execution, with completion options and required or optional reviewers                          |
| `listSecurityGroups`           | List security groups, scoped to a project or the organization                                                                        |
| `listProjectMembers`           | Resolve a project security group (Contributors by default) to the people in it, nested groups expanded, as one dataset               |
| `addProjectGroupMember`        | Add a user to a project security group by email; idempotent                                                                          |
| `listGroupRules`               | List the organization's group rules and the projects each one grants membership in                                                   |
| `auditGroupRuleCoverage`       | Compare every project against every group rule and report the gaps                                                                   |
| `addProjectsToGroupRules`      | Add projects to one or more group rules in a single fan-out                                                                          |
| `addProjectsToUserEntitlement` | Grant one user project membership directly, outside the group rules                                                                  |
| `addUserEntitlements`          | Add people (including B2B guests) to the organization with an access level and project membership; sends the invitation email        |
| `snapshotWorkItems`            | Capture a project's work items (type, title, state, parent, creator, assignee) as one dataset                                        |
| `applyWorkItemPlan`            | Apply a board plan in one sweep: create items under a parent, re-parent, and update state, assignee and comments; dry run by default |
| `rollupParentStates`           | Roll parent work-item state up from children in one sweep                                                                            |

I set reviewers per pull request in `createPullRequests` with
`requiredReviewers` and `optionalReviewers`, each a list of emails, UPNs,
identity ids or team names. The method adds them with
`az repos pr reviewer add`, one call for each list, so I never have to look up
an identity id first. It refuses `me` (the result would depend on who runs it)
and any name az would read as an `@file` reference.

A re-run adds any declared reviewer the pull request doesn't carry yet. It
matches existing reviewers by identity id or unique name, and a team by display
name only when that name is qualified with this project (`[Project]\Team`), so a
same-named team in another project doesn't count. It never removes a reviewer
and never demotes a required one. When a reviewer already on the pull request as
optional is now declared required, the method asks az to make it required and
records the outcome az reports: if the reply doesn't show it as required, it
lands in `reviewersNotPromoted` rather than being claimed as promoted. A name in
both lists is added once, as required.

The method reads the az reply rather than trusting the request. The written
`pullRequest` record lists in `reviewersAdded` each reviewer az resolved to an
identity, with the required flag az reported, and in `reviewersUnresolved` any
name az returned no identity for. An unresolved name or a failed reviewer call
fails the method once every record is written, and the error names the pull
request, the batch (required or optional), the names in it and what had already
landed. On a dry run the reviewer calls go into the plannedChange with
everything else; an existing pull request's record carries `reviewersPlanned`,
and a new pull request writes no record at all, since it doesn't exist yet.

```yaml
pullRequests:
  - sourceBranch: feat/new-room-template
    title: Add the new room template
    requiredReviewers: [alice@example.com]
    optionalReviewers: [bob@example.com, Platform Team]
```

### azure-vwan

The vWAN model manages the full hub-and-spoke topology as a set of
interdependent resources, from the WAN itself through virtual hubs, hub-to-VNet
connections, VPN sites, and VPN gateways.

| Method                   | Description                                                                     |
| ------------------------ | ------------------------------------------------------------------------------- |
| `list`                   | List virtual WANs in a resource group                                           |
| `get`                    | Get a virtual WAN by name                                                       |
| `create`                 | Create a virtual WAN                                                            |
| `delete`                 | Delete a virtual WAN                                                            |
| `listHubs`               | List virtual hubs in a vWAN                                                     |
| `getHub`                 | Get a virtual hub by name                                                       |
| `createHub`              | Create a virtual hub with address prefix and region                             |
| `deleteHub`              | Delete a virtual hub                                                            |
| `listHubConnections`     | List VNet connections on a hub                                                  |
| `createHubConnection`    | Connect a VNet to a virtual hub                                                 |
| `deleteHubConnection`    | Remove a VNet connection from a hub                                             |
| `listVpnSites`           | List VPN sites in a resource group                                              |
| `getVpnSite`             | Get a VPN site by name                                                          |
| `createVpnSite`          | Create a VPN site with device properties and link configuration                 |
| `deleteVpnSite`          | Delete a VPN site                                                               |
| `listVpnGateways`        | List VPN gateways in a resource group                                           |
| `getVpnGateway`          | Get a VPN gateway by name                                                       |
| `setVpnGatewayScaleUnit` | Set the scale unit count on an S2S VPN gateway (idempotent)                     |
| `inventory`              | Full inventory of all vWAN resources (WANs, hubs, connections, sites, gateways) |

`setVpnGatewayScaleUnit` is the primary cost lever on a vWAN S2S gateway: each
scale unit is 500 Mbps of aggregate tunnel throughput and bills hourly whether
or not the tunnels carry traffic. Size it against observed peak throughput
rather than tunnel count. Re-provisioning briefly drops every tunnel on the
gateway, so treat it as a maintenance-window change.

### azure-resource-group

Resource group lifecycle. `delete` removes the group with everything in it, so
it needs `confirm: true` to run live.

| Method   | Description                                  |
| -------- | -------------------------------------------- |
| `list`   | List resource groups in a subscription       |
| `get`    | Get a resource group by name                 |
| `create` | Create a resource group in a location        |
| `delete` | Delete a resource group and all its contents |

### azure-topology

The topology model operates at the subscription level rather than on individual
resources. `inventory` discovers all resources across 16 Azure resource types
and produces per-resource data handles that downstream workflows can reference,
while `generate` builds Mermaid diagrams with Azure-branded colors and resource
relationship mapping. For cost, `costEstimate` calls the Azure Retail Pricing
API directly (no authentication required) to estimate monthly spend for VMs and
firewalls, and `exportTemplate` pulls the full ARM template for a resource
group.

| Method           | Description                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inventory`      | Discover all resources across the subscription (or a single resource group)                                                                      |
| `generate`       | Produce a Mermaid diagram of network topology with Azure-branded colors; pass `versionTagKey` to label nodes with a version tag of your choosing |
| `costEstimate`   | Estimate monthly VM and firewall costs via the Azure Retail Pricing API                                                                          |
| `exportTemplate` | Export the full ARM template for a resource group                                                                                                |

### azure-face

The Face model wraps the
[Azure AI Vision Face REST API](https://learn.microsoft.com/rest/api/face/) for
identity-aware room workflows. It is the only type in this extension that does
not shell out to `az`: it is a data-plane REST service authenticated by a
per-resource subscription key, so it carries its own fetch-based client and its
own global arguments (`endpoint`, `key`) supplied from vault. The recognition
pipeline is: a camera frame goes to `detect` (returns ephemeral faceIds), those
faceIds go to `identify` (1:N match against a PersonGroup), and the matched
Person's `userData` field carries the Entra objectId that a downstream
room-presence workflow consumes to load the right AV scene.

`detect` works at all Face subscription tiers today. `identify`,
`addPersonFace`, and `trainPersonGroup` are gated behind Microsoft's
[Limited Access](https://aka.ms/facerecognition) program for the Face API and
will return HTTP 401 until that approval is in place. Liveness detection is not
offered: Azure liveness is a client-side SDK session flow, not a single REST
call.

| Method                         | Description                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `detect`                       | Detect faces in an image URL; returns ephemeral faceIds for `identify`                                 |
| `identify`                     | 1:N identify faceIds against a PersonGroup; top candidate `userData` = Entra objectId (Limited Access) |
| `createPersonGroup`            | Create a PersonGroup for enrollment                                                                    |
| `listPersonGroups`             | List all PersonGroups under the Face resource                                                          |
| `deletePersonGroup`            | Delete a PersonGroup and all its Persons/faces (destructive)                                           |
| `addPerson`                    | Add a Person with `userData` set to the Entra objectId                                                 |
| `addPersonFace`                | Enroll a face image for a Person (Limited Access)                                                      |
| `listPersons`                  | List enrolled Persons in a PersonGroup                                                                 |
| `trainPersonGroup`             | Trigger training after enrollment changes (Limited Access)                                             |
| `getPersonGroupTrainingStatus` | Poll training status until `succeeded`                                                                 |

### azure-ai-foundry

This model covers Azure AI Foundry and the AI Services accounts it is built on.
`listDeployments` is a fan-out: omit `accountName` to sweep every account in the
subscription in one run. Foundry projects and connections are read over ARM (the
CLI does not expose them yet). Account keys are never fetched; data-plane
credentials belong in vaults, following the `azure-face` pattern.

| Method             | Description                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `listAccounts`     | List AI Services / Cognitive Services accounts, optionally filtered by kind (AIServices, OpenAI, Face, ...) |
| `getAccount`       | Get a single account                                                                                        |
| `syncAccount`      | Refresh stored account state without making changes                                                         |
| `listDeployments`  | List model deployments on one account, or fan out across every account in scope                             |
| `createDeployment` | Deploy a model (name, version, format, SKU, capacity); idempotent                                           |
| `deleteDeployment` | Remove a model deployment; idempotent                                                                       |
| `listProjects`     | List Foundry projects on an account (AIServices kind)                                                       |
| `listConnections`  | List Foundry connections on an account (metadata only, no secrets)                                          |
| `listModels`       | Snapshot the deployable model catalog for a region as one resource                                          |
| `listUsage`        | Snapshot per-region quota usage (current vs. limit) as one resource                                         |

### azure-ai-search

Azure AI Search is the retrieval layer behind Foundry RAG agents, and this model
manages the search service itself. Admin and query keys are never fetched, and
index and document operations are data plane and out of scope.

| Method   | Description                                                                   |
| -------- | ----------------------------------------------------------------------------- |
| `list`   | List search services (subscription-wide via ARM when no resource group given) |
| `get`    | Get a search service                                                          |
| `sync`   | Refresh stored state without making changes                                   |
| `create` | Create a search service (SKU, replicas, partitions); idempotent               |
| `delete` | Delete a search service and its indexes; idempotent                           |

### azure-cosmos

This is a read-only Cosmos DB inventory over the SQL (Core) API surface, and
keys and connection strings are deliberately excluded.

| Method           | Description                                                 |
| ---------------- | ----------------------------------------------------------- |
| `list`           | List Cosmos DB accounts in a resource group or subscription |
| `get`            | Get a Cosmos DB account                                     |
| `sync`           | Refresh stored state without making changes                 |
| `listDatabases`  | List SQL databases on an account                            |
| `listContainers` | List containers in a database                               |

### azure-staticwebapp

This is a read-only Static Web Apps inventory. Creation is excluded because real
deployments are wired to a repo and CI, and app settings and deployment tokens
are secret material that never flows through model data.

| Method             | Description                                              |
| ------------------ | -------------------------------------------------------- |
| `list`             | List Static Web Apps in a resource group or subscription |
| `get`              | Get a Static Web App                                     |
| `sync`             | Refresh stored state without making changes              |
| `listEnvironments` | List deployment environments (including production)      |

### azure-servicebus

This is a read-only Service Bus inventory in which queue and topic entities
carry message-depth attributes for monitoring. Authorization rules and SAS keys
are excluded.

| Method              | Description                                 |
| ------------------- | ------------------------------------------- |
| `listNamespaces`    | List Service Bus namespaces                 |
| `getNamespace`      | Get a namespace                             |
| `syncNamespace`     | Refresh stored state without making changes |
| `listQueues`        | List queues in a namespace                  |
| `listTopics`        | List topics in a namespace                  |
| `listSubscriptions` | List subscriptions on a topic               |

### azure-eventgrid

This is a read-only Event Grid inventory covering custom topics, system topics,
and the event subscriptions on a source resource. Subscription destinations are
stored with webhook URLs stripped of their query string (see
[Stored record schemas](#stored-record-schemas)).

| Method              | Description                                       |
| ------------------- | ------------------------------------------------- |
| `listTopics`        | List custom topics                                |
| `getTopic`          | Get a custom topic                                |
| `syncTopic`         | Refresh stored state without making changes       |
| `listSystemTopics`  | List system topics                                |
| `listSubscriptions` | List event subscriptions for a source resource id |

### azure-postgres-flexible-server

This is a read-only inventory of the Flexible Server offering (not the retired
single server). Server, database, and firewall lifecycle stay out of scope, and
no method returns connection credentials. Contributed by
[@NeilHanlon](https://github.com/NeilHanlon).

| Method              | Description                                                        |
| ------------------- | ------------------------------------------------------------------ |
| `list`              | List flexible servers in a resource group or subscription          |
| `get`               | Get a flexible server (SKU, storage, HA, backup, network exposure) |
| `sync`              | Refresh stored state without making changes                        |
| `listDatabases`     | List databases on a server                                         |
| `listFirewallRules` | List public-access firewall rules on a server                      |

### azure-recovery-services-vault

This model reads backup posture and also handles vault creation and VM
protection enrollment, with the immutability and soft-delete confirm gates
described under [Dry-run by default](#dry-run-by-default). The read methods were
contributed by [@NeilHanlon](https://github.com/NeilHanlon).

| Method                | Description                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list`                | List Recovery Services vaults in a resource group or subscription                                                                                                                                                  |
| `get`                 | Get a vault                                                                                                                                                                                                        |
| `sync`                | Refresh stored state without making changes                                                                                                                                                                        |
| `listBackupItems`     | List the items protected by a vault                                                                                                                                                                                |
| `listPolicies`        | List the backup policies in a vault                                                                                                                                                                                |
| `create`              | Create a vault, or converge an existing one (confirm for `immutabilityState: Locked`, or `Disabled` on a vault whose immutability is on)                                                                           |
| `setBackupProperties` | Set storage redundancy, soft delete and related vault properties (confirm for soft delete `AlwaysOn` or `Disable`, or a retention shorter than the current one; an unreadable current retention counts as shorter) |
| `enableProtection`    | Enroll a VM in backup under a policy                                                                                                                                                                               |

### azure-resource-provider

Resource provider namespaces must be registered on a subscription before
resources of that provider can be created.

| Method     | Description                                                            |
| ---------- | ---------------------------------------------------------------------- |
| `list`     | List resource providers and their registration state                   |
| `get`      | Get one provider namespace and its registration state                  |
| `register` | Register a provider namespace on the subscription (dry run by default) |

### azure-log-analytics-workspace

This is a read-only workspace inventory for the ingestion side of Azure Monitor,
and shared keys are never fetched. Contributed by
[@NeilHanlon](https://github.com/NeilHanlon).

| Method | Description                                                       |
| ------ | ----------------------------------------------------------------- |
| `list` | List Log Analytics workspaces in a resource group or subscription |
| `get`  | Get a workspace (SKU, retention, ingestion settings)              |
| `sync` | Refresh stored state without making changes                       |

### azure-network-interface

This is a read-only NIC inventory. The NIC is the join point between VMs,
subnets, NSGs, and IPs that `azure-topology` approximates. Contributed by
[@NeilHanlon](https://github.com/NeilHanlon).

| Method | Description                                                   |
| ------ | ------------------------------------------------------------- |
| `list` | List network interfaces in a resource group or subscription   |
| `get`  | Get a NIC (IP configurations, attached VM, NSG, DNS settings) |
| `sync` | Refresh stored state without making changes                   |

### azure-cost

Actual billed spend, and the evidence needed to act on it. This is the
counterpart to `azure-topology`'s `costEstimate`, which projects forward from
resource config and Retail Pricing, while `azure-cost` reports what was really
billed and why. Every method is read-only.

| Method                       | Description                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `queryCosts`                 | Billed cost from Cost Management, sliced by service, resource, meter, resource type, or resource group                                           |
| `vmUtilization`              | Per-VM CPU and network utilization over a window, with an idle/oversized verdict                                                                 |
| `auditNetworkSpend`          | Whether network plumbing earns its price: firewall in the data path, shadowed rules, gateway scale units vs. throughput, tunnels with no traffic |
| `findOrphans`                | Unattached disks, unassociated public IPs, ownerless NICs, and stale snapshots via Resource Graph                                                |
| `advisorCostRecommendations` | Azure Advisor cost recommendations and Consumption reservation recommendations                                                                   |
| `benefitRecommendations`     | Savings plan benefit recommendations from Cost Management, for the subscription or a billing scope                                               |
| `listMarkupRules`            | Partner markup rules on a Microsoft Customer Agreement (partner) billing profile                                                                 |

Every record that comes from a paged or multi-part read carries `complete` (or
`truncated`) and the list of what was skipped and why. A failed metric or
diagnostic-settings read is recorded as skipped, never reported as a clean
negative finding, and is logged as a `WARNING:` line.

Three things worth knowing before acting on the output:

**Group by `Meter` rather than only by `ServiceName`.** A service-level rollup
hides the changes that matter. An added VPN scale unit, a new per-branch
connection unit, or a firewall tier change all appear at meter level as a
changed hour count against a specific meter, while the service total just drifts
upward without explanation.

**Advisor is evidence, not instruction.** It reads idle CPU without knowing
workload intent. A capacity-sized appliance (a conferencing node, a media
transcoder) looks idle by design and must be judged on traffic counters and its
vendor's core-count floor, not CPU percentage. Downsizing one to the SKU Advisor
suggests can leave it unable to do its job at all. Equally, settle right-sizing
_before_ buying any reservation: a reservation bought against a SKU you are
about to change is wasted money.

**Liveness is judged from time-series metrics, not counters.**
`auditNetworkSpend` measures tunnel traffic from Azure Monitor rather than the
cumulative `ingressBytesTransferred`/`egressBytesTransferred` fields on the
gateway resource. Those counters reset when a gateway is re-provisioned, so
immediately after any scale-unit change a busy tunnel reads as zero, which is
enough to make an audit recommend deleting connections that are carrying
production traffic.

## Workflows

The extension bundles five workflows that compose these models into common
operations: Entra user provisioning, RBAC and AI inventory snapshots, Azure
Boards state rollup, and a monthly cost review. Each one either expects a named
model instance or runs against the type directly, as noted in its description.

| Workflow                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@dougschaefer/provision-entra-user` | Dry run by default (pass `dryRun=false` to create the user). Operator-facing entrypoint that takes non-secret user fields (`displayName`, `userPrincipalName`, optional `mailNickname`) and delegates to `azure-ad-user.provision`. The temp password is generated inside the model and never crosses an input, log, audit entry, or stored resource. Expects an `azure-ad-user` instance named `entra-users`.                                      |
| `@dougschaefer/azure-rbac-audit`     | Read-only subscription RBAC snapshot for access reviews: every role assignment at every scope (including management-group inheritance on az CLI 2.87+), every deny assignment, and every custom role definition, captured as versioned model data. Pass `fast: true` to skip principal/role-name resolution on large tenants. Expects an `azure-role-assignment` instance named `rbac-assignments`.                                                 |
| `@dougschaefer/azure-ai-inventory`   | Read-only subscription AI footprint snapshot: every AI Services account, every model deployment (single fan-out run), and every AI Search service. Expects an `azure-ai-foundry` instance named `ai-foundry` and an `azure-ai-search` instance named `ai-search`.                                                                                                                                                                                   |
| `@dougschaefer/boards-state-rollup`  | Roll Azure Boards parent work-item state up from children (in progress as soon as any child starts, done once every child is done). Dry run by default; pass `dryRun=false` to write. Runs against an `azure-devops` instance named `azure-boards`.                                                                                                                                                                                                 |
| `@dougschaefer/azure-cost-review`    | Read-only monthly cost review. Pulls billed spend sliced by service, meter, and resource, then gathers acting evidence: VM utilization, a network-spend audit, an orphan sweep, and Advisor/reservation recommendations. Uses direct type execution, so it needs no pre-existing model instance; pass `subscriptionId` (and `hubResourceGroup` if the subscription has hub networking). Steps run sequentially because they share one model's lock. |

## Installation

Install the extension from the swamp registry with a single pull:

```bash
swamp extension pull @dougschaefer/azure
```

## Setup

All models authenticate through the Azure CLI, so you need `az` installed and an
active login session before running any methods.

1. Install the
   [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and
   authenticate:

```bash
az login
```

2. Create a swamp vault and store your subscription ID:

```bash
swamp vault create azure --type local_encryption
swamp vault put azure SUBSCRIPTION_ID   # prompts for the value
```

3. Create a model instance, wiring the subscription ID from vault:

```bash
swamp model create @dougschaefer/azure-vm my-vms --json
```

When prompted for the `subscriptionId` global argument, use the vault expression
`${{ vault.get('azure', 'SUBSCRIPTION_ID') }}`. You can also set a default
resource group at this point, which saves you from passing it on every method
call.

4. Run methods against the instance:

```bash
swamp model method run my-vms list --json
```

For the DevOps model, you will need a separate vault entry for your organization
URL:

```bash
swamp vault put azure-devops ORG_URL   # prompts; e.g. https://dev.azure.com/your-org
```

The `azure-face` model does not use the `az` session. Create a dedicated vault
and store the Face resource endpoint and subscription key:

```bash
swamp vault create azure-face --type local_encryption
swamp vault put azure-face endpoint   # prompts; https://<resource>.cognitiveservices.azure.com
swamp vault put azure-face key        # prompts for the subscription key
```

Wire them into the instance global arguments as
`${{ vault.get('azure-face', 'endpoint') }}` and
`${{ vault.get('azure-face', 'key') }}`. `detect` works on any tier;
`identify`/enrollment/training require Microsoft Limited Access.

The Entra ID models (`azure-ad-*`) are tenant-scoped rather than
subscription-scoped: they take no `subscriptionId` and run `az ad` against
whatever tenant your `az login` session is signed in to. They require directory
read permissions (e.g. Directory Readers / `Directory.Read.All`), and credential
and membership writes require the corresponding directory roles. The
`azure-defender` model requires the Security Reader role to read posture, and
Security Admin to change pricing tiers.

## API Compatibility

Most operations run Azure CLI 2.x via a `Deno.Command` subprocess with an args
array (no shell interpolation). Every `az` call has a timeout and is killed when
the run is cancelled. Some methods call REST APIs directly with `fetch`: Azure
Resource Manager (Cost Management, Resource Graph, Advisor, Consumption, Azure
AI Search management), Microsoft Graph, and the Azure DevOps variable-group API
(whose paging token arrives only in a response header) with a token from the
active `az` session, the Face data-plane API with its subscription key, and the
public
[Azure Retail Pricing API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices)
(no authentication) for the topology model's `costEstimate`. Every HTTP request
has a timeout; idempotent requests (GET, PUT, DELETE) are retried with backoff
on 429 and 5xx, honouring `Retry-After`, and POST and PATCH are never retried.

Records of resources that live in a resource group are named
`<resourceGroup>--<name>` (child resources
`<resourceGroup>--<parent>--<child>`), so two resources with the same name in
different resource groups never overwrite each other. Where one model stores
several kinds of resource, the name carries a kind segment so a hub never shares
a name with the WAN it belongs to: `azure-vwan` uses `<rg>--vwan--<name>`,
`<rg>--hub--<name>`, `<rg>--site--<name>`, `<rg>--gateway--<name>`,
`<rg>--hub--<hub>--conn--<name>` and `<rg>--_inventory` for its inventory run;
`azure-firewall` uses `<rg>--firewall--<name>`, `<rg>--policy--<name>` and
`<rg>--policy--<policy>--rcg--<group>`. Globally unique resources (Key Vault,
SQL servers, Cosmos DB, Service Bus, PostgreSQL) and Entra objects keep their
own names or object ids.

Tested against Azure CLI 2.87 and 2.88. Direct REST calls pin their API versions
in code (for example 2026-11-01 for Azure AI Search management and Azure AI
Foundry); everything that goes through `az` uses whichever API versions the
installed CLI targets.

## Stored record schemas

Two rules decide how strict a stored record's schema is:

- Records the extension builds itself (plans, audits, summaries, per-item
  results, list-run records with `truncated`/`complete`) are strict: every field
  is declared and nothing else is kept.
- Records stored from Azure (an ARM resource, an `az` result, a Graph or DevOps
  object) declare the fields this extension and its workflows read, and keep the
  rest of the payload verbatim, so newer Azure fields are never dropped. Only
  the top level of such a record is open; nested blobs are typed as plain
  records. Secret-named fields (shared keys, account keys, connection strings,
  passwords) are redacted in every plan, and in the stored records known to
  carry them: VPN gateway connections, AI Foundry connections, and Event Grid
  subscription destinations (whose webhook URLs lose their query string).

## License

MIT
