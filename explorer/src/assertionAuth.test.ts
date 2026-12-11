import { describe, expect, it } from "vitest";

import {
  ASSERTION_AUD,
  ASSERTION_HEADER,
  ASSERTION_ISS,
  DEV_ASSERTION_SECRET,
  mintSoftprobeAssertion,
  verifySoftprobeAssertion,
} from "./assertionAuth";

describe("Softprobe assertion", () => {
  it("rejects tampered tokens, wrong secrets, and expired tokens", async () => {
    const token = await mintSoftprobeAssertion(
      {
        sub: "user-1",
        workspace_id: "11111111-1111-4111-8111-111111111111",
        roles: ["member"],
      },
      DEV_ASSERTION_SECRET,
    );
    expect(await verifySoftprobeAssertion(token + "x", DEV_ASSERTION_SECRET)).toBeNull();
    expect(await verifySoftprobeAssertion(token, "wrong-secret")).toBeNull();
    expect(await verifySoftprobeAssertion("not-a-jwt", DEV_ASSERTION_SECRET)).toBeNull();
    const expired = await mintSoftprobeAssertion(
      { sub: "user-1", workspace_id: "11111111-1111-4111-8111-111111111111", ttlSec: -10 },
      DEV_ASSERTION_SECRET,
    );
    expect(await verifySoftprobeAssertion(expired, DEV_ASSERTION_SECRET)).toBeNull();
  });

  it("mints a verifiable short-lived assertion", async () => {
    const token = await mintSoftprobeAssertion(
      {
        sub: "user-1",
        workspace_id: "11111111-1111-4111-8111-111111111111",
        email: "a@b.co",
        roles: ["member"],
      },
      DEV_ASSERTION_SECRET,
    );
    const claims = await verifySoftprobeAssertion(token, DEV_ASSERTION_SECRET);
    expect(claims).toMatchObject({
      iss: ASSERTION_ISS,
      aud: ASSERTION_AUD,
      sub: "user-1",
      workspace_id: "11111111-1111-4111-8111-111111111111",
      email: "a@b.co",
    });
    expect(claims && "tenant_key" in claims).toBe(false);
    expect(claims?.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("mints and verifies typed capability claims", async () => {
    const token = await mintSoftprobeAssertion(
      {
        sub: "agent-1",
        workspace_id: "11111111-1111-4111-8111-111111111111",
        agent_id: "agent-1",
        agent_name: "Agent One",
        capabilities: ["ingest"],
      },
      DEV_ASSERTION_SECRET,
    );
    const claims = await verifySoftprobeAssertion(token, DEV_ASSERTION_SECRET);

    expect(claims?.agent_id).toBe("agent-1");
    expect(claims?.capabilities).toEqual(["ingest"]);

    const serviceToken = await mintSoftprobeAssertion(
      {
        sub: "thelake-service",
        capabilities: ["resolve_ingestion_key"],
      },
      DEV_ASSERTION_SECRET,
    );
    const serviceClaims = await verifySoftprobeAssertion(serviceToken, DEV_ASSERTION_SECRET);
    expect(serviceClaims?.capabilities).toEqual(["resolve_ingestion_key"]);
  });
});

describe("assertion header constant", () => {
  it("uses the #39 header name", () => {
    expect(ASSERTION_HEADER).toBe("X-Softprobe-Assertion");
  });
});
