import { describe, expect, test } from "vitest";
import {
  buildCanonicalQuery,
  buildCanonicalUri,
  deriveSigV4SigningKey,
  encodeRfc3986,
  formatAmzDate,
  sha256Hex,
  signAwsV4Request,
} from "../src/cache/sigv4.ts";

describe("AWS Signature Version 4 signing", () => {
  test("matches the official AWS SigV4 IAM GET test vector byte for byte", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      region: "us-east-1",
      service: "iam",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      now: new Date("2015-08-30T12:36:00.000Z"),
    });

    expect(signed.amzDate).toBe("20150830T123600Z");
    expect(signed.dateStamp).toBe("20150830");
    expect(signed.credentialScope).toBe("20150830/us-east-1/iam/aws4_request");
    expect(signed.signedHeaders).toBe("content-type;host;x-amz-date");
    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/",
        "Action=ListUsers&Version=2010-05-08",
        "content-type:application/x-www-form-urlencoded; charset=utf-8",
        "host:iam.amazonaws.com",
        "x-amz-date:20150830T123600Z",
        "",
        "content-type;host;x-amz-date",
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ].join("\n"),
    );
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20150830T123600Z",
        "20150830/us-east-1/iam/aws4_request",
        "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59",
      ].join("\n"),
    );
    expect(
      deriveSigV4SigningKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20150830", "us-east-1", "iam").toString("hex"),
    ).toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
    expect(signed.signature).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
    expect(signed.headers.authorization).toBe(signed.authorization);
    expect(signed.headers["x-amz-content-sha256"]).toBeUndefined();
  });

  test("signAwsV4Request signs S3 PUT payload digest and credential scope", () => {
    const body = '{"ok":true}';
    const signed = signAwsV4Request({
      method: "PUT",
      url: "https://r2.example.test/bucket/superman/v1/r3dlex/superman/ac/sha256-abc.json",
      region: "auto",
      service: "s3",
      accessKeyId: "R2KEY",
      secretAccessKey: "R2SECRET",
      headers: { "Content-Type": "application/json" },
      body,
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.payloadHash).toBe(sha256Hex(body));
    expect(signed.headers["x-amz-content-sha256"]).toBe(signed.payloadHash);
    expect(signed.credentialScope).toBe("20261216/auto/s3/aws4_request");
    expect(signed.signedHeaders).toBe("content-type;host;x-amz-content-sha256;x-amz-date");
  });

  test("signAwsV4Request adds trimmed x-amz-security-token when sessionToken is provided", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://r2.example.test/bucket/item.json",
      region: "auto",
      service: "s3",
      accessKeyId: "R2KEY",
      secretAccessKey: "R2SECRET",
      sessionToken: "  tok-123  ",
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.headers["x-amz-security-token"]).toBe("tok-123");
    expect(signed.signedHeaders).toBe("host;x-amz-content-sha256;x-amz-date;x-amz-security-token");
  });

  test("signAwsV4Request preserves an explicit Host header override", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://r2.example.test/bucket/item.json",
      region: "auto",
      service: "s3",
      accessKeyId: "R2KEY",
      secretAccessKey: "R2SECRET",
      headers: { Host: "custom.r2.example.test" },
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.headers.host).toBe("custom.r2.example.test");
  });

  test("signAwsV4Request collapses repeated spaces and tabs in custom header values", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://r2.example.test/bucket/item.json",
      region: "auto",
      service: "s3",
      accessKeyId: "R2KEY",
      secretAccessKey: "R2SECRET",
      headers: { "X-Custom": "  a   \t  b  " },
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.headers["x-custom"]).toBe("a b");
    expect(signed.signedHeaders).toBe("host;x-amz-content-sha256;x-amz-date;x-custom");
  });

  test("omits x-amz-security-token when sessionToken is whitespace only", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://r2.example.test/bucket/item.json",
      region: "auto",
      service: "s3",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "   \t  ",
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.headers["x-amz-security-token"]).toBeUndefined();
    expect(signed.signedHeaders).toBe("host;x-amz-content-sha256;x-amz-date");
  });

  test("uses current timestamp and empty payload hash when optional S3 signing fields are omitted", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://r2.example.test/bucket/item.json",
      region: "auto",
      service: "s3",
      accessKeyId: "AK",
      secretAccessKey: "SK",
    });

    expect(signed.amzDate).toMatch(/^\d{8}T\d{6}Z$/u);
    expect(signed.payloadHash).toBe(sha256Hex(""));
    expect(signed.headers["x-amz-content-sha256"]).toBe(signed.payloadHash);
  });

  test("encodeRfc3986 percent-encodes RFC 3986 reserved punctuation while keeping unreserved characters", () => {
    expect(encodeRfc3986("a!b'c(d)e*f~_-.")).toBe("a%21b%27c%28d%29e%2Af~_-.");
  });

  test.each([
    {
      label: "relative path with spaces, encoded spaces, and malformed percent escape",
      input: "bucket/my file/a%20b/%E0%A4%A",
      expected: "/bucket/my%20file/a%20b/%25E0%25A4%25A",
    },
    { label: "trailing slash path", input: "bucket/", expected: "/bucket/" },
    { label: "root slash", input: "/", expected: "/" },
  ])("buildCanonicalUri normalizes $label", ({ input, expected }) => {
    expect(buildCanonicalUri(input)).toBe(expected);
  });

  test.each([
    { label: "empty search string", input: "", expected: "" },
    { label: "bare question mark", input: "?", expected: "" },
    {
      label: "mixed keys, duplicate keys, empty pairs, valueless flags, and malformed escapes",
      input: "?b=2&a=1&a=2&a=3&flag&&bad=%E0%A4%A",
      expected: "a=1&a=2&a=3&b=2&bad=%25E0%25A4%25A&flag=",
    },
    { label: "duplicate keys in descending value order", input: "?a=3&a=1&a=2", expected: "a=1&a=2&a=3" },
    { label: "leading-question-mark-omitted descending keys", input: "z=1&a=2", expected: "a=2&z=1" },
  ])("buildCanonicalQuery canonicalizes $label", ({ input, expected }) => {
    expect(buildCanonicalQuery(input)).toBe(expected);
  });

  test("formatAmzDate formats a valid UTC Date into SigV4 amzDate and dateStamp", () => {
    expect(formatAmzDate(new Date("2026-01-02T03:04:05.678Z"))).toEqual({
      amzDate: "20260102T030405Z",
      dateStamp: "20260102",
    });
  });

  test("formatAmzDate throws on an invalid Date instance", () => {
    expect(() => formatAmzDate(new Date(Number.NaN))).toThrow("invalid SigV4 timestamp");
  });
});
