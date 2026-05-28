// ============================================================================
//  Canal 4 TV — Backend proxy autoalojado (reemplazo de las funciones Base44)
// ----------------------------------------------------------------------------
//  Reúne en un solo servidor las tres piezas que antes vivían en Base44:
//    1. POST /functions/xtreamProxy  -> proxy de player_api.php (API Xtream)
//    2. POST /functions/hlsProxy     -> resolución RTMP->HLS / proxy de stream
//    3. GET  /  ?url=...             -> proxy de streaming HLS (.m3u8 / .ts)
//                                       con reescritura de manifiestos
//
//  Ejecutar en local:
//    deno run --allow-net --allow-env proxy-server.ts
//
//  Variables de entorno:
//    PORT              Puerto de escucha            (por defecto 8787)
//    PUBLIC_PROXY_URL  URL pública de ESTE servidor (por defecto http://localhost:PORT)
//                      -> se usa para reescribir las URLs de segmentos en los
//                         manifiestos .m3u8. En producción debe ser tu dominio
//                         HTTPS real (p.ej. https://proxy.tudominio.com).
// ============================================================================

const PORT = Number(Deno.env.get("PORT") ?? 8787);
// URL pública de ESTE servidor. Orden de preferencia:
//   1. Variable de entorno PUBLIC_PROXY_URL (la más fiable si la defines).
//   2. Detectada automáticamente desde la petición (host/proto), que en Deno
//      Deploy es la URL pública real -> evita tener que configurar nada.
//   3. localhost (solo en desarrollo).
function getPublicBase(req: Request): string {
  const fromEnv = Deno.env.get("PUBLIC_PROXY_URL");
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  try {
    const u = new URL(req.url);
    const host = req.headers.get("x-forwarded-host") ?? u.host;
    const proto = req.headers.get("x-forwarded-proto") ?? u.protocol.replace(/:$/, "");
    return `${proto || "https"}://${host}`;
  } catch {
    return `http://localhost:${PORT}`;
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ── Utilidades ──────────────────────────────────────────────────────────────
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-cache" },
  });
}

// rtmp:// -> lista de URLs HLS candidatas a probar
function rtmpToHlsCandidates(url: string): string[] {
  const withoutProto = url.replace(/^rtmps?:\/\//, "");
  const slashIdx = withoutProto.indexOf("/");
  if (slashIdx === -1) return [];
  const host = withoutProto.slice(0, slashIdx);
  const rest = withoutProto.slice(slashIdx + 1);
  const parts = rest.split("/");
  const streamKey = parts[parts.length - 1];
  return [
    `https://${host}/hls/${streamKey}.m3u8`,
    `https://${host}/live/${streamKey}/index.m3u8`,
    `https://${host}/${rest}.m3u8`,
    `https://${host}/streams/${streamKey}.m3u8`,
  ];
}

// ── 1) Proxy de la API Xtream (player_api.php) ───────────────────────────────
async function handleXtreamProxy(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const { server, username, password, action, extra } = body ?? {};

  if (!server || !username || !password) {
    return json({ error: "Missing required parameters" }, 400);
  }

  const base = String(server).replace(/^http:\/\//i, "https://").replace(/\/$/, "");

  let url: string;
  if (action === "authenticate") {
    url = `${base}/player_api.php?username=${username}&password=${password}`;
  } else if (action) {
    url = `${base}/player_api.php?username=${username}&password=${password}&action=${action}${extra || ""}`;
  } else {
    return json({ error: "Missing action" }, 400);
  }

  try {
    const response = await fetch(url, { headers: { "User-Agent": UA } });
    if (!response.ok) return json({ error: `Server error: ${response.status}` }, 502);
    const data = await response.json();
    return json(data);
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
}

// ── 2/3) Proxy de streaming (HLS / TS / RTMP->HLS) ──────────────────────────
// Acepta la URL destino por ?url= (GET) o por body { url } (POST).
async function handleStreamProxy(req: Request): Promise<Response> {
  const publicBase = getPublicBase(req);
  let targetUrl: string | null = null;

  if (req.method === "GET") {
    targetUrl = new URL(req.url).searchParams.get("url");
  } else {
    const body = await req.json().catch(() => ({}));
    targetUrl = body?.url ?? null;
  }

  if (!targetUrl) return json({ error: "Missing url parameter" }, 400);

  try {
    // RTMP: buscar un HLS equivalente y devolver su URL
    if (targetUrl.startsWith("rtmp://") || targetUrl.startsWith("rtmps://")) {
      const candidates = rtmpToHlsCandidates(targetUrl);
      for (const candidate of candidates) {
        try {
          const r = await fetch(candidate, {
            headers: { "User-Agent": UA },
            signal: AbortSignal.timeout(5000),
          });
          if (r.ok) {
            const text = await r.text();
            return json({ hlsUrl: candidate, manifest: text.slice(0, 200) });
          }
        } catch { /* probar siguiente candidato */ }
      }
      return json(
        { error: "No se encontró un stream HLS accesible para esta URL RTMP", tried: candidates },
        404,
      );
    }

    // HTTP/HTTPS
    if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
      // Para HTTPS sobre IP (certs autofirmados), reintentar por http://
      const isSelfSigned = /https?:\/\/\d+\.\d+\.\d+\.\d+/.test(targetUrl);
      let fetchUrl = targetUrl;
      if (isSelfSigned && targetUrl.startsWith("https://")) {
        fetchUrl = targetUrl.replace(/^https:\/\//, "http://");
      }

      const response = await fetch(fetchUrl, { headers: { "User-Agent": UA } });
      if (!response.ok) return json({ error: `Upstream error: ${response.status}` }, 502);

      const contentType =
        response.headers.get("content-type") || "application/vnd.apple.mpegurl";

      // Manifiesto M3U8: reescribir las URLs de segmentos para que pasen por este proxy
      if (contentType.includes("mpegurl") || targetUrl.includes(".m3u8")) {
        let manifest = await response.text();

        const baseUrl = new URL(targetUrl);
        const baseOrigin = `${baseUrl.protocol}//${baseUrl.host}`;
        const basePath = targetUrl.substring(0, targetUrl.lastIndexOf("/") + 1);

        manifest = manifest
          .split("\n")
          .map((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith("#") || trimmed === "") return line;

            let absoluteUrl: string;
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
              absoluteUrl = trimmed;
            } else if (trimmed.startsWith("/")) {
              absoluteUrl = `${baseOrigin}${trimmed}`;
            } else {
              absoluteUrl = `${basePath}${trimmed}`;
            }

            // Reescribir http:// y HTTPS sobre IP (autofirmado) a través del proxy
            if (
              absoluteUrl.startsWith("http://") ||
              /https?:\/\/\d+\.\d+\.\d+\.\d+/.test(absoluteUrl)
            ) {
              return `${publicBase}/?url=${encodeURIComponent(absoluteUrl)}`;
            }
            return absoluteUrl;
          })
          .join("\n");

        return new Response(manifest, {
          status: 200,
          headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache" },
        });
      }

      // Segmentos TS y demás binarios: reenviar el stream
      const isTs =
        targetUrl.endsWith(".ts") ||
        contentType.includes("video/") ||
        contentType.includes("octet-stream");

      return new Response(response.body, {
        status: 200,
        headers: {
          ...CORS,
          "Content-Type": isTs ? "video/mp2t" : contentType,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-cache",
        },
      });
    }

    return json({ error: "Formato de URL no soportado" }, 400);
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
}

// ── Router ───────────────────────────────────────────────────────────────────
Deno.serve({ port: PORT }, async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const { pathname } = new URL(req.url);

  // Funciones nombradas (equivalentes a base44.functions.invoke)
  if (pathname === "/functions/xtreamProxy") return handleXtreamProxy(req);
  if (pathname === "/functions/hlsProxy") return handleStreamProxy(req);

  // Proxy de streaming directo: GET /?url=... (y alias /stream)
  if (pathname === "/" || pathname === "/stream") return handleStreamProxy(req);

  if (pathname === "/health") return json({ ok: true });

  return json({ error: "Not found" }, 404);
});

console.log(`✅ Proxy escuchando en http://localhost:${PORT}`);
const _envBase = Deno.env.get("PUBLIC_PROXY_URL");
console.log(`   URL pública: ${_envBase ?? "auto (detectada por petición)"}`);
