import next from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const config = [
  ...next,
  ...nextTs,
  { ignores: [".next/**", ".next-proxycheck/**", "node_modules/**", "next-env.d.ts"] },
  {
    rules: {
      // Server text is shown as text, never as HTML.
      "react/no-danger": "error",
      "no-console": "error",
    },
  },
];

export default config;
