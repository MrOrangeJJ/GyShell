/** Who may connect to the WebSocket gateway: the address filter of the lan and custom modes, and the access token. */

export interface WebSocketAccessTokenAuth {
  verifyToken: (token: string) => Promise<boolean> | boolean;
  allowLocalhostWithoutToken?: boolean;
}

export interface WebSocketIpFilter {
  mode: "lan" | "custom";
  /** Parsed CIDR strings for custom mode */
  allowedCidrs: string[];
}

/** Why a client may not connect from its address, or null when it may. */
export function resolveIpFilterError(
  filter: WebSocketIpFilter | undefined,
  rawAddress: string,
): string | null {
  if (!filter) return null;
  if (isLoopbackAddress(rawAddress)) {
    return null;
  }

  const ipv4 = resolveRemoteIpv4(rawAddress);
  if (!ipv4) {
    // Non-IPv4 addresses (pure IPv6) are blocked in lan/custom modes
    return "connection not allowed by IP filter";
  }

  if (filter.mode === "lan") {
    if (!isPrivateLanAddress(ipv4)) {
      return "not a LAN address";
    }
    return null;
  }

  if (filter.mode === "custom") {
    const allowed = filter.allowedCidrs.some((cidr) => {
      const ipNum = parseIpv4ToNum(ipv4);
      return ipNum !== null && isIpv4InCidr(ipNum, cidr.trim());
    });
    if (!allowed) {
      return "IP not in allowed ranges";
    }
    return null;
  }

  return null;
}

/** Why a client may not connect by its access token, or null when it may. */
export async function resolveConnectionAuthError(
  auth: WebSocketAccessTokenAuth | undefined,
  request: any | undefined,
  logger: { warn(message: string, error?: unknown): void },
): Promise<string | null> {
  if (!auth) return null;

  const allowLocalWithoutToken = auth.allowLocalhostWithoutToken !== false;
  const isLocalConnection = isLoopbackAddress(
    String(request?.socket?.remoteAddress || ""),
  );
  if (allowLocalWithoutToken && isLocalConnection) {
    return null;
  }

  const token = extractAccessToken(request);
  if (!token) {
    return "missing access token";
  }

  try {
    const valid = await auth.verifyToken(token);
    if (!valid) {
      return "invalid access token";
    }
    return null;
  } catch (error) {
    logger.warn(
      "[WebSocketGatewayAdapter] Access token verification failed.",
      error,
    );
    return "token verification failed";
  }
}

function extractAccessToken(request?: any): string | null {
  const fromAuthHeader = readBearerToken(request?.headers?.authorization);
  if (fromAuthHeader) return fromAuthHeader;

  const fromHeader = readHeaderToken(request?.headers?.["x-access-token"]);
  if (fromHeader) return fromHeader;

  const rawUrl = typeof request?.url === "string" ? request.url : "";
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl, "ws://localhost");
    const fromQuery = parsed.searchParams.get("access_token");
    if (fromQuery && fromQuery.trim()) {
      return fromQuery.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function readBearerToken(raw: unknown): string | null {
  const header = readHeaderToken(raw);
  if (!header) return null;
  const matched = /^Bearer\s+(.+)$/i.exec(header);
  if (!matched) return null;
  const token = matched[1].trim();
  return token || null;
}

function readHeaderToken(raw: unknown): string | null {
  if (typeof raw === "string") {
    const token = raw.trim();
    return token || null;
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const token = entry.trim();
      if (token) return token;
    }
  }
  return null;
}

export function isLoopbackAddress(rawAddress: string): boolean {
  const normalized = rawAddress
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!normalized) return false;

  const withoutZone = normalized.split("%")[0];
  if (withoutZone === "localhost" || withoutZone === "::1") return true;
  if (withoutZone.startsWith("127.")) return true;
  if (withoutZone.startsWith("::ffff:")) {
    return isLoopbackAddress(withoutZone.slice("::ffff:".length));
  }
  return false;
}

function resolveRemoteIpv4(rawAddress: string): string | null {
  const normalized = rawAddress
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const withoutZone = normalized.split("%")[0];
  if (withoutZone.startsWith("::ffff:")) {
    return withoutZone.slice("::ffff:".length);
  }
  // Return as-is if it looks like IPv4
  if (/^\d+\.\d+\.\d+\.\d+$/.test(withoutZone)) {
    return withoutZone;
  }
  return null;
}

function isPrivateLanAddress(ipStr: string): boolean {
  const ipNum = parseIpv4ToNum(ipStr);
  if (ipNum === null) return false;
  const LAN_CIDRS = [
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
  ];
  return LAN_CIDRS.some((cidr) => isIpv4InCidr(ipNum, cidr));
}

function isIpv4InCidr(ipNum: number, cidr: string): boolean {
  const slashIdx = cidr.indexOf("/");
  if (slashIdx < 0) {
    const ip = parseIpv4ToNum(cidr.trim());
    return ip !== null && ip === ipNum;
  }
  const networkIp = parseIpv4ToNum(cidr.slice(0, slashIdx).trim());
  const prefix = parseInt(cidr.slice(slashIdx + 1), 10);
  if (networkIp === null || isNaN(prefix) || prefix < 0 || prefix > 32)
    return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) >>> 0 === (networkIp & mask) >>> 0;
}

function parseIpv4ToNum(ipStr: string): number | null {
  const parts = ipStr.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    const n = parseInt(part, 10);
    if (isNaN(n) || n < 0 || n > 255) return null;
    num = (num * 256 + n) >>> 0;
  }
  return num;
}
