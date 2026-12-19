declare module "*.sql" {
  const text: string;
  export default text;
}

declare namespace Cloudflare {
  interface Env {
    COORDINATOR: DurableObjectNamespace<import("./coordinator").Coordinator>;
    MCP_OBJECT: DurableObjectNamespace<import("./mcp").TeamMcp>;
    ASSETS: Fetcher;
    ADMIN_TOKEN?: string;
    ACCESS_AUD?: string;
    ACCESS_TEAM_DOMAIN?: string;
  }
}
interface Env extends Cloudflare.Env {}
