export const isDemo = () => globalThis.document?.documentElement?.hasAttribute("data-demo") ?? false;
export const demoNotice = "Read-only demo · Imports, uploads and changes are disabled.";
