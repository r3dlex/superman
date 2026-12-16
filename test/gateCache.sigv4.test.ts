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

  test("signs S3 PUT requests with x-amz-content-sha256, session token, explicit host, and normalized header whitespace", () => {
    const body = '{"ok":true}';
    const signed = signAwsV4Request({
      method: "PUT",
      url: "https://r2.example.test/bucket/superman/v1/r3dlex/superman/ac/sha256-abc.json",
      region: "auto",
      service: "s3",
      accessKeyId: "R2KEY",
      secretAccessKey: "R2SECRET",
      sessionToken: "  tok-123  ",
      headers: {
        Host: "custom.r2.example.test",
        "X-Custom": "  a   \t  b  ",
        "Content-Type": "application/json",
      },
      body,
      now: new Date("2026-12-16T08:09:10.000Z"),
    });

    expect(signed.payloadHash).toBe(sha256Hex(body));
    expect(signed.headers["x-amz-content-sha256"]).toBe(signed.payloadHash);
    expect(signed.headers["x-amz-security-token"]).toBe("tok-123");
    expect(signed.headers.host).toBe("custom.r2.example.test");
    expect(signed.headers["x-custom"]).toBe("a b");
    expect(signed.signedHeaders).toBe(
      "content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-custom",
    );
    expect(signed.credentialScope).toBe("20261216/auto/s3/aws4_request");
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

  test("encodes RFC 3986 reserved punctuation and canonicalizes relative, trailing-slash, and malformed URI segments", () => {
    expect(encodeRfc3986("a!b'c(d)e*f~_-.")).toBe("a%21b%27c%28d%29e%2Af~_-.");
    expect(buildCanonicalUri("bucket/my file/a%20b/%E0%A4%A")).toBe("/bucket/my%20file/a%20b/%25E0%25A4%25A");
    expect(buildCanonicalUri("bucket/")).toBe("/bucket/");
    expect(buildCanonicalUri("/")).toBe("/");
  });

  test("sorts canonical query parameters by key and value in both ascending and descending input order", () => {
    expect(buildCanonicalQuery("")).toBe("");
    expect(buildCanonicalQuery("?")).toBe("");
    expect(buildCanonicalQuery("?b=2&a=1&a=2&a=3&flag&&bad=%E0%A4%A")).toBe("a=1&a=2&a=3&b=2&bad=%25E0%25A4%25A&flag=");
    expect(buildCanonicalQuery("?a=3&a=1&a=2")).toBe("a=1&a=2&a=3");
    expect(buildCanonicalQuery("z=1&a=2")).toBe("a=2&z=1");
  });

  test("formats UTC timestamps as SigV4 amzDate and rejects invalid Date instances", () => {
    expect(formatAmzDate(new Date("2026-01-02T03:04:05.678Z"))).toEqual({
      amzDate: "20260102T030405Z",
      dateStamp: "20260102",
    });
    expect(() => formatAmzDate(new Date(Number.NaN))).toThrow("invalid SigV4 timestamp");
  });
});
