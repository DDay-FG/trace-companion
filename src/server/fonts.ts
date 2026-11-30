import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_FONTS_DIR = join(homedir(), "Library", "Fonts");

export const FONT_ALLOWLIST: Readonly<Record<string, string>> = Object.freeze({
  "/fonts/sohne-buch.otf": "Söhne-Buch.otf",
  "/fonts/sohne-buch-kursiv.otf": "Söhne-BuchKursiv.otf",
  "/fonts/sohne-kraftig.otf": "Söhne-Kräftig.otf",
  "/fonts/sohne-halbfett.otf": "Söhne-Halbfett.otf",
  "/fonts/sohne-mono-buch.otf": "SöhneMono-Buch.otf",
  "/fonts/sohne-mono-kraftig.otf": "SöhneMono-Kräftig.otf",
});

export async function serveFont(
  pathname: string,
  method: string,
  fontsDir: string = DEFAULT_FONTS_DIR,
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (!Object.prototype.hasOwnProperty.call(FONT_ALLOWLIST, pathname)) {
    return new Response(JSON.stringify({ error: "Font not found" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const filename = FONT_ALLOWLIST[pathname];
  const candidates = [
    join(fontsDir, filename),
    join(fontsDir, filename.normalize("NFD")),
    join(fontsDir, filename.normalize("NFC")),
  ];

  for (const fullPath of candidates) {
    const file = Bun.file(fullPath);
    if (await file.exists()) {
      const headers = new Headers({
        "Content-Type": "font/otf",
        "Content-Length": String(file.size),
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      });
      return new Response(method === "HEAD" ? null : file, {
        status: 200,
        headers,
      });
    }
  }

  return new Response(JSON.stringify({ error: "Font file unavailable" }), {
    status: 404,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
