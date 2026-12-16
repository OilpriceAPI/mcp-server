declare module "cloudflare:node" {
  export function handleAsNodeRequest(port: number, request: Request): Promise<Response>;
}
declare module "*.sha256" {
  const text: string;
  export default text;
}
