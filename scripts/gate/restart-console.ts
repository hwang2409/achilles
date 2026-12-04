export function isRestartConsoleError(restarting: boolean, text: string, url: string, origin: string): boolean {
  if (!restarting || text !== "Failed to load resource: net::ERR_CONNECTION_REFUSED") return false;
  const location = URL.parse(url);
  return location !== null && location.origin === origin && location.pathname.startsWith("/api/");
}
