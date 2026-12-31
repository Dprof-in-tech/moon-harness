import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  authenticate,
  configureAuth,
  jwtAuth,
  verifyHs256Jwt,
} from "@/lib/auth/adapter";

const b64 = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

function sign(
  claims: object,
  secret: string,
  header: object = { alg: "HS256", typ: "JWT" },
) {
  const body = `${b64(header)}.${b64(claims)}`;
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

const future = Math.floor(Date.now() / 1000) + 600;
const request = (token?: string) =>
  new Request("http://x/", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

describe("verifyHs256Jwt", () => {
  it("accepts a valid token", () => {
    expect(
      verifyHs256Jwt(sign({ sub: "u1", exp: future }, "s3cret"), "s3cret")?.sub,
    ).toBe("u1");
  });

  it("rejects a wrong secret, a tampered payload, expiry and a missing exp", () => {
    const good = sign({ sub: "u1", exp: future }, "s3cret");
    expect(verifyHs256Jwt(good, "other")).toBeNull();
    const [h, , s] = good.split(".");
    expect(
      verifyHs256Jwt(
        `${h}.${b64({ sub: "admin", exp: future })}.${s}`,
        "s3cret",
      ),
    ).toBeNull();
    expect(
      verifyHs256Jwt(sign({ sub: "u1", exp: 1 }, "s3cret"), "s3cret"),
    ).toBeNull();
    expect(verifyHs256Jwt(sign({ sub: "u1" }, "s3cret"), "s3cret")).toBeNull();
  });

  it("rejects alg none and any algorithm other than HS256", () => {
    const none = `${b64({ alg: "none" })}.${b64({ sub: "u1", exp: future })}.`;
    expect(verifyHs256Jwt(none, "s3cret")).toBeNull();
    expect(
      verifyHs256Jwt(
        sign({ sub: "u1", exp: future }, "s3cret", { alg: "HS512" }),
        "s3cret",
      ),
    ).toBeNull();
  });
});

describe("authenticate", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    configureAuth(null);
  });

  it("fails closed with no adapter and no secret", async () => {
    delete process.env.AUTH_JWT_SECRET;
    expect(
      await authenticate(request(sign({ sub: "u1", exp: future }, "x"))),
    ).toBeNull();
  });

  it("uses AUTH_JWT_SECRET when set", async () => {
    process.env.AUTH_JWT_SECRET = "s3cret";
    const user = await authenticate(
      request(sign({ sub: "u1", email: "a@b.c", exp: future }, "s3cret")),
    );
    expect(user).toEqual({ id: "u1", email: "a@b.c", name: null });
    expect(await authenticate(request())).toBeNull();
  });

  it("checks issuer and audience when configured", async () => {
    const adapter = jwtAuth({ secret: "s", issuer: "me", audience: "app" });
    expect(
      await adapter(
        request(sign({ sub: "u", iss: "me", aud: ["app"], exp: future }, "s")),
      ),
    ).not.toBeNull();
    expect(
      await adapter(
        request(sign({ sub: "u", iss: "them", aud: "app", exp: future }, "s")),
      ),
    ).toBeNull();
    expect(
      await adapter(
        request(sign({ sub: "u", iss: "me", aud: "other", exp: future }, "s")),
      ),
    ).toBeNull();
  });

  it("prefers a configured adapter and treats its failure as unauthenticated", async () => {
    configureAuth(async () => ({ id: "custom" }));
    expect((await authenticate(request()))?.id).toBe("custom");
    configureAuth(async () => {
      throw new Error("idp down");
    });
    expect(await authenticate(request())).toBeNull();
  });
});
