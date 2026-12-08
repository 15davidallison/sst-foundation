import assert from "node:assert/strict";
import { it } from "node:test";
import { appDomain, appHost } from "../src/domain.ts";

const ZONE = "Z0855983AUK3W0X54ZNV";
const CERT = "arn:aws:acm:us-east-1:329968994594:certificate/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

it("production at <app>.<base>, every other stage one label under it", () => {
  assert.equal(appHost("donut-nook", "production"), "donut-nook.opinionatedsoftware.org");
  assert.equal(appHost("donut-nook", "staging"), "staging.donut-nook.opinionatedsoftware.org");
  assert.equal(appHost("donut-nook", "pr-41"), "pr-41.donut-nook.opinionatedsoftware.org");
  assert.equal(appHost("donut-nook", "dev-david"), "dev-david.donut-nook.opinionatedsoftware.org");
  assert.equal(appHost("offering", "production", "production", "example.org"), "offering.example.org");
});

it("refuses names that would land outside the app's certificate", () => {
  assert.throws(() => appHost("Donut_Nook", "staging"), /DNS label/);
  assert.throws(() => appHost("-x", "staging"), /DNS label/);
  assert.throws(() => appHost("locksmith", "acct-tooling"), /no web address/);
  assert.throws(() => appHost("donut-nook", "qa"), /stage/i);
  assert.throws(() => appHost("donut-nook", "production", "live"), /production/);
});

it("appDomain checks the zone id and that the certificate is in us-east-1", () => {
  assert.deepEqual(appDomain({ app: "offering", stage: "pr-64", zoneId: ZONE, certificateArn: CERT }), {
    name: "pr-64.offering.opinionatedsoftware.org",
    zoneId: ZONE,
    certificateArn: CERT,
  });
  assert.throws(() => appDomain({ app: "offering", stage: "staging", zoneId: "nope", certificateArn: CERT }), /zone id/);
  assert.throws(
    () => appDomain({ app: "offering", stage: "staging", zoneId: ZONE, certificateArn: CERT.replace("us-east-1", "us-west-2") }),
    /us-east-1/,
  );
});
