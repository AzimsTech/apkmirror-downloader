import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * APKMirror serves Cloudflare managed challenges to clients whose TLS
 * fingerprints look "non-browser" (Node/Bun fetch, plain curl from
 * datacenter IPs). Plain curl works from residential IPs; when it is
 * challenged we retry through Python's curl_cffi, which impersonates
 * the current Chrome TLS/HTTP2 fingerprint.
 *
 * curl_cffi alone is not always enough: from datacenter IPs Cloudflare
 * can still answer with a managed challenge (`cf-mitigated: challenge`)
 * that requires JavaScript. When that happens we fall back to a real
 * headless Chrome via Playwright, let it solve the challenge, and keep
 * the resulting cookies (notably `cf_clearance`) in a jar shared by the
 * rest of the run.
 */
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const CURL = process.platform === "win32" ? "curl.exe" : "curl";
const PYTHON = process.platform === "win32" ? "python" : "python3";

const COOKIE_JAR = join(tmpdir(), `apkmd-cookies-${process.pid}.json`);

process.once("exit", () => {
  rmSync(COOKIE_JAR, { force: true });
});

const CFFI_SCRIPT = String.raw`
import json
import os
import re
import sys
import time

url, out, cookie_path, mode = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

CHALLENGE_MARKERS = ("Just a moment", "Enable JavaScript and cookies")
CHALLENGE_STATUSES = (403, 503)
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"
)


def log(message):
    print(message, file=sys.stderr, flush=True)


def load_cookies():
    try:
        with open(cookie_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception:
        return None, []
    return data.get("ua"), data.get("cookies", [])


def save_cookies(ua, cookies):
    try:
        with open(cookie_path, "w", encoding="utf-8") as handle:
            json.dump({"ua": ua, "cookies": cookies}, handle)
    except Exception as exc:
        log("[apkmd] could not save cookies: %s" % exc)


def jar_to_list(jar):
    cookies = []
    for cookie in jar:
        cookies.append(
            {
                "name": cookie.name,
                "value": cookie.value,
                "domain": cookie.domain,
                "path": cookie.path,
                "expires": cookie.expires,
                "secure": bool(cookie.secure),
                "httpOnly": bool(cookie._rest.get("HttpOnly", False)),
                "sameSite": cookie._rest.get("SameSite"),
            }
        )
    return cookies


def apply_cookies(session, cookies):
    for cookie in cookies:
        try:
            session.cookies.set(
                cookie["name"],
                cookie["value"],
                domain=cookie.get("domain"),
                path=cookie.get("path") or "/",
            )
        except Exception:
            pass


def is_challenge(response):
    if response.status_code in CHALLENGE_STATUSES:
        return True
    if response.headers.get("cf-mitigated") == "challenge":
        return True
    head = response.content[:8192]
    return any(marker.encode() in head for marker in CHALLENGE_MARKERS)


def write_text(text):
    with open(out, "w", encoding="utf-8") as handle:
        handle.write(text)


def target_list():
    names = []
    try:
        from curl_cffi.requests.impersonate import BrowserTypeLiteral

        names = list(BrowserTypeLiteral.__args__)
    except Exception:
        pass

    def version(name):
        match = re.fullmatch(r"chrome(\d+)", name)
        return int(match.group(1)) if match else -1

    modern = sorted(
        [
            name
            for name in names
            if re.fullmatch(r"chrome\d+", name) and version(name) >= 120
        ],
        key=version,
        reverse=True,
    )

    ordered = []
    for name in ["chrome"] + modern[:4] + [
        "firefox147",
        "firefox144",
        "safari260",
        "safari184",
    ]:
        if name == "chrome" or name in names:
            if name not in ordered:
                ordered.append(name)
    return ordered or ["chrome"]


def browser_fetch(ua):
    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        raise RuntimeError("Playwright is not installed (%s)" % exc)

    candidates = []
    executable = os.environ.get("APKMD_BROWSER_EXECUTABLE")
    if executable:
        candidates.append(("exe", executable))
    for channel in [
        os.environ.get("APKMD_BROWSER_CHANNEL", ""),
        "chrome",
        "msedge",
        "",
    ]:
        candidate = ("channel", channel) if channel else ("bundled", None)
        if candidate not in candidates:
            candidates.append(candidate)

    last_error = None
    for kind, value in candidates:
        try:
            with sync_playwright() as playwright:
                options = {
                    "headless": os.environ.get("APKMD_BROWSER_HEADFUL") != "1",
                    "args": [
                        "--disable-blink-features=AutomationControlled",
                        "--no-sandbox",
                        "--disable-dev-shm-usage",
                    ],
                }
                if kind == "exe":
                    options["executable_path"] = value
                elif kind == "channel":
                    options["channel"] = value

                browser = playwright.chromium.launch(**options)
                context = browser.new_context(
                    user_agent=ua,
                    locale="en-US",
                    viewport={"width": 1366, "height": 900},
                    accept_downloads=True,
                )
                page = context.new_page()
                page.add_init_script(
                    """
                    Object.defineProperty(navigator, 'webdriver', {get: () => undefined});
                    Object.defineProperty(navigator, 'languages', {get: () => ['en-US', 'en']});
                    Object.defineProperty(navigator, 'plugins', {get: () => [1, 2, 3, 4, 5]});
                    window.chrome = window.chrome || { runtime: {} };
                    """
                )
                if mode == "download":
                    log("[apkmd] browser fallback: downloading %s" % url)
                    download_timeout = int(
                        os.environ.get("APKMD_BROWSER_DOWNLOAD_TIMEOUT", "120000")
                    )
                    try:
                        with page.expect_download(timeout=download_timeout) as download_info:
                            try:
                                page.goto(url, wait_until="commit", timeout=120000)
                            except Exception:
                                pass
                        download = download_info.value
                        download.save_as(out)
                        status = 200
                        final_url = "https://www.apkmirror.com/" + download.suggested_filename
                    except Exception:
                        log("[apkmd] browser download event timed out; using request context")
                        response = context.request.get(
                            url,
                            headers={"Referer": page.url},
                            timeout=600000,
                        )
                        if response.status != 200:
                            raise RuntimeError("HTTP %s" % response.status)
                        with open(out, "wb") as handle:
                            handle.write(response.body())
                        status = response.status
                        disposition = response.headers.get("content-disposition", "")
                        match = re.search(
                            r"filename\*?=(?:UTF-8'')?\"?([^\";]+)",
                            disposition,
                        )
                        final_url = (
                            "https://www.apkmirror.com/" + match.group(1)
                            if match
                            else str(response.url)
                        )
                else:
                    log("[apkmd] browser fallback: fetching %s" % url)
                    response = page.goto(
                        url,
                        wait_until="domcontentloaded",
                        timeout=120000,
                    )
                    status = response.status if response else 0
                    deadline = time.time() + 90
                    html = ""
                    while time.time() < deadline:
                        html = page.content()
                        if not any(marker in html for marker in CHALLENGE_MARKERS):
                            break
                        time.sleep(2)
                    html = page.content()
                    if any(marker in html for marker in CHALLENGE_MARKERS):
                        raise RuntimeError("the Cloudflare challenge did not clear")
                    # The challenge may have been served with a 403/503 that
                    # the browser resolved via JS; the content is valid now.
                    status = 200
                    write_text(html)
                    final_url = page.url

                save_cookies(ua, context.cookies())
                browser.close()
                redirected = int(
                    mode != "download" and final_url.rstrip("/") != url.rstrip("/")
                )
                return status, final_url, redirected
        except Exception as exc:
            last_error = exc
            log(
                "[apkmd] browser fallback via %s %s failed: %s"
                % (kind, value or "chromium", exc)
            )

    raise RuntimeError("all browser fallbacks failed: %s" % last_error)


def main():
    try:
        from curl_cffi import requests
    except Exception as exc:
        log("[apkmd] curl_cffi is not installed (%s)" % exc)
        if os.environ.get("APKMD_DISABLE_BROWSER") != "1":
            status, final_url, redirected = browser_fetch(DEFAULT_UA)
            print("%d\t%s\t%d\tbrowser" % (status, final_url, redirected))
            return
        print("0\t%s\t0\tunavailable" % url)
        return

    saved_ua, saved_cookies = load_cookies()
    last_status = 0
    last_url = url
    last_ua = saved_ua or DEFAULT_UA

    if os.environ.get("APKMD_FORCE_BROWSER") == "1":
        status, final_url, redirected = browser_fetch(last_ua)
        print("%d\t%s\t%d\tbrowser" % (status, final_url, redirected))
        return

    for target in target_list():
        try:
            session = requests.Session(impersonate=target)
        except Exception as exc:
            log("[apkmd] curl_cffi target %s unavailable: %s" % (target, exc))
            continue

        if saved_ua:
            session.headers["User-Agent"] = saved_ua
        apply_cookies(session, saved_cookies)
        ua = session.headers.get("User-Agent") or last_ua

        try:
            if mode == "download":
                response = session.get(
                    url, allow_redirects=True, timeout=3600, stream=True
                )
            else:
                response = session.get(url, allow_redirects=True, timeout=120)
        except Exception as exc:
            log("[apkmd] curl_cffi %s failed: %s" % (target, exc))
            continue

        last_status, last_url, last_ua = (
            response.status_code,
            str(response.url),
            ua,
        )
        save_cookies(ua, jar_to_list(session.cookies.jar))

        if not is_challenge(response):
            if mode == "download":
                with open(out, "wb") as handle:
                    for chunk in response.iter_content(65536):
                        if chunk:
                            handle.write(chunk)
            else:
                write_text(response.text)
            print(
                "%d\t%s\t%d\tcurl_cffi:%s"
                % (
                    response.status_code,
                    response.url,
                    1 if response.history else 0,
                    target,
                )
            )
            return

        log(
            "[apkmd] Cloudflare challenge (HTTP %s, cf-mitigated=%s) with %s"
            % (
                response.status_code,
                response.headers.get("cf-mitigated"),
                target,
            )
        )

    if os.environ.get("APKMD_DISABLE_BROWSER") != "1":
        try:
            status, final_url, redirected = browser_fetch(last_ua)
            print("%d\t%s\t%d\tbrowser" % (status, final_url, redirected))
            return
        except Exception as exc:
            log("[apkmd] browser fallback failed: %s" % exc)

    print("%d\t%s\t0\tchallenge" % (last_status, last_url))


if __name__ == "__main__":
    main()
`;

const COMMON_ARGS = [
  "-sS",
  "-L",
  "--compressed",
  "-A",
  USER_AGENT,
  "-H",
  "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "-H",
  "Accept-Language: en-US,en;q=0.9",
  "--connect-timeout",
  "30",
  "--retry",
  "3",
  "--retry-delay",
  "2",
] as const;

const CHALLENGE_MARKERS = ["Just a moment", "Enable JavaScript and cookies"];

export type CurlMeta = {
  status: number;
  url: string;
  redirected: boolean;
};

function runCurl(url: string, outFile: string, maxTime: number) {
  return new Promise<CurlMeta>((resolve, reject) => {
    const child = spawn(CURL, [
      ...COMMON_ARGS,
      "--max-time",
      `${maxTime}`,
      "-o",
      outFile,
      "-w",
      "%{http_code}\t%{url_effective}\t%{num_redirects}",
      url,
    ]);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) {
        reject(new Error(`curl exited with code ${code}: ${stderr.trim()}`));
        return;
      }

      const [status, effectiveUrl, numRedirects] = stdout.trim().split("\t");
      resolve({
        status: Number(status),
        url: effectiveUrl,
        redirected: Number(numRedirects) > 0,
      });
    });
  });
}

function runCffi(url: string, outFile: string, mode: "text" | "download") {
  return new Promise<CurlMeta>((resolve, reject) => {
    const child = spawn(PYTHON, [
      "-c",
      CFFI_SCRIPT,
      url,
      outFile,
      COOKIE_JAR,
      mode,
    ]);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => {
      if (stderr.trim()) {
        process.stderr.write(stderr);
      }
      if (code !== 0) {
        reject(
          new Error(
            `curl_cffi helper exited with code ${code}: ${stderr.trim()}`,
          ),
        );
        return;
      }

      const [status, effectiveUrl, numRedirects] = stdout.trim().split("\t");
      resolve({
        status: Number(status),
        url: effectiveUrl,
        redirected: Number(numRedirects) > 0,
      });
    });
  });
}

function fileLooksLikeChallenge(path: string) {
  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    const head = buf.subarray(0, n).toString("utf8");
    return CHALLENGE_MARKERS.some(marker => head.includes(marker));
  } catch {
    return false;
  }
}

function isChallengeStatus(status: number) {
  return status === 403 || status === 503;
}

async function fetchSmart(
  url: string,
  outFile: string,
  maxTime: number,
  mode: "text" | "download",
) {
  let meta = await runCurl(url, outFile, maxTime);

  const challenged =
    isChallengeStatus(meta.status) || fileLooksLikeChallenge(outFile);

  if (challenged && !process.env.APKMD_DISABLE_CFFI) {
    console.error(
      `[apkmd] Cloudflare challenge (HTTP ${meta.status}), retrying with Chrome impersonation...`,
    );
    try {
      meta = await runCffi(url, outFile, mode);
    } catch (err) {
      console.error(
        `[apkmd] curl_cffi/browser fallback failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  return meta;
}

function makeTempPath() {
  return join(tmpdir(), `apkmd-${randomBytes(8).toString("hex")}`);
}

export async function curlText(url: string) {
  const tmp = makeTempPath();

  try {
    const meta = await fetchSmart(url, tmp, 120, "text");
    if (meta.status !== 200) {
      throw new Error(`HTTP ${meta.status} for ${url}`);
    }

    const { readFile } = await import("node:fs/promises");
    const text = await readFile(tmp, "utf8");

    if (CHALLENGE_MARKERS.some(marker => text.includes(marker))) {
      throw new Error(
        "This page cannot be loaded without JavaScript and cookies enabled :(",
      );
    }

    return { ...meta, text };
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function curlDownload(url: string, dest: string) {
  const dir = dirname(dest);
  if (dir && dir !== "." && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  try {
    const meta = await fetchSmart(url, dest, 3600, "download");
    if (meta.status !== 200) {
      throw new Error(`HTTP ${meta.status} while downloading ${url}`);
    }

    return meta;
  } catch (err) {
    rmSync(dest, { force: true });
    throw err;
  }
}
