import { assertEquals } from "jsr:@std/assert@1.0.13";
import { lastSegment, normLocation, skuName } from "./_resource_view.ts";

Deno.test("normLocation folds case and spaces", () => {
  assertEquals(normLocation("East US 2"), "eastus2");
  assertEquals(normLocation("eastus2"), "eastus2");
  assertEquals(normLocation(undefined), undefined);
});

Deno.test("lastSegment takes the last id segment, lower-cased", () => {
  assertEquals(
    lastSegment(
      "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/PIP-1",
    ),
    "pip-1",
  );
  assertEquals(lastSegment("pip-2"), "pip-2");
  assertEquals(lastSegment(""), undefined);
  assertEquals(lastSegment(42), undefined);
});

Deno.test("skuName reads a nested sku name", () => {
  assertEquals(skuName({ name: "Standard", tier: "Regional" }), "Standard");
  assertEquals(skuName(undefined), undefined);
});
