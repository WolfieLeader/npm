import { oxfmtConfig } from "coding-kit";

// The packages keep their own package.json key order.
export default { ...oxfmtConfig({ ignorePatterns: ["**/dist/**", "**/.turbo/**"] }), sortPackageJson: false };
