import { knipConfig } from "coding-kit";

export default knipConfig({
  // generate-certs' interop test runs the system openssl when it exists. No package provides it.
  ignoreBinaries: ["openssl"],
  workspaces: {
    ".": {
      entry: ["scripts/*.ts"],
      project: ["scripts/*.ts"],
    },
    "packages/*": {
      project: ["src/**/*.ts!", "!src/**/__tests__/**!"],
    },
    "examples/*": {
      project: ["src/**/*.ts"],
    },
  },
});
