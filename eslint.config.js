import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", ".work", "coverage", "runs", "fixtures"] },
  ...tseslint.configs.recommended,
);
