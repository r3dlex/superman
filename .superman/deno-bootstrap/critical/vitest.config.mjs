export default {
  test: {
    environment: "node",
    include: [".superman/deno-bootstrap/critical/*.critical.test.ts"],
    passWithNoTests: false,
    testTimeout: 600_000,
    hookTimeout: 60_000,
  },
};
