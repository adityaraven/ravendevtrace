import { describe, it, expect } from "vitest";
import {
  redactString,
  redactValue,
  REDACTED,
} from "../src/redact/secrets.js";

describe("redactString", () => {
  it("redacts OpenAI/Anthropic style sk- keys", () => {
    const out = redactString("key=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890 end");
    expect(out).toContain(`[${REDACTED}:api_key]`);
    expect(out).not.toContain("sk-ant-api03");
  });

  it("redacts GitHub tokens", () => {
    const out = redactString("token ghp_abcdefghijklmnopqrstuvwxyz0123456789!");
    expect(out).toContain(`[${REDACTED}:github_token]`);
    expect(out).not.toContain("ghp_");
    expect(redactString("github_pat_11ABCDEFG0123456789_abcdefghijklmnop")).toContain(
      `[${REDACTED}:github_token]`
    );
  });

  it("redacts AWS access key ids", () => {
    const out = redactString("AKIAIOSFODNN7EXAMPLE");
    expect(out).toBe(`[${REDACTED}:aws_key]`);
  });

  it("redacts bearer tokens", () => {
    const out = redactString("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
    expect(out).toContain(`[${REDACTED}:bearer]`);
    expect(out).not.toContain("eyJhbGci");
  });

  it("redacts PEM private key blocks across lines", () => {
    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc123\n-----END RSA PRIVATE KEY-----";
    const out = redactString(`before\n${pem}\nafter`);
    expect(out).toContain(`[${REDACTED}:private_key]`);
    expect(out).not.toContain("MIIEowIBAAKCAQEA");
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  it("redacts key=value secrets", () => {
    const out = redactString("password=hunter2 api_key=xyz123 secret: topsecret");
    expect(out).toContain(`[${REDACTED}:secret]`);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("xyz123");
    expect(out).not.toContain("topsecret");
  });

  it("redacts credentials embedded in connection strings", () => {
    const out = redactString("postgres://admin:s3cr3tP@db.example.com:5432/app");
    expect(out).not.toContain("s3cr3tP");
    expect(out).toContain("postgres://admin:");
    expect(out).toContain("@db.example.com:5432/app");
  });

  it("leaves clean text untouched", () => {
    const clean = "Edited src/auth/AuthService.java to add token expiry validation";
    expect(redactString(clean)).toBe(clean);
  });
});

describe("redactValue", () => {
  it("recursively redacts nested objects and arrays", () => {
    const v = {
      path: "src/a.ts",
      nested: { headers: ["Bearer abcdefghijklmnopqrstuvwxyz123456", "ok"] },
      list: [{ password: "hunter2" }],
    };
    const out = redactValue(v) as any;
    expect(out.path).toBe("src/a.ts");
    expect(out.nested.headers[0]).toContain(REDACTED);
    expect(out.nested.headers[1]).toBe("ok");
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("redacts values whose key looks secret even if value is short", () => {
    const out = redactValue({ token: "abc", apiKey: "def", password: "ghi", other: "abc" }) as any;
    expect(out.token).toBe(`[${REDACTED}:secret]`);
    expect(out.apiKey).toBe(`[${REDACTED}:secret]`);
    expect(out.password).toBe(`[${REDACTED}:secret]`);
    expect(out.other).toBe("abc");
  });

  it("does not mutate the input", () => {
    const v = { a: "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890" };
    redactValue(v);
    expect(v.a).toContain("sk-ant");
  });
});
