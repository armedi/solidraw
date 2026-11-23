import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemBrowserCandidates } from "../src/browser.ts";

const dirs = (...entries: string[]) => entries.join(path.delimiter);

describe("systemBrowserCandidates", () => {
  it("searches PATH directories by preferred executable name, Chrome first", () => {
    const candidates = systemBrowserCandidates("linux", {}, dirs("/opt/bin", "/usr/bin"));
    expect(candidates).toContain(path.join("/opt/bin", "google-chrome-stable"));
    expect(candidates).toContain(path.join("/usr/bin", "chromium"));
    expect(candidates).toContain(path.join("/usr/bin", "microsoft-edge"));
    expect(candidates.indexOf(path.join("/opt/bin", "google-chrome"))).toBeLessThan(
      candidates.indexOf(path.join("/usr/bin", "google-chrome")),
    );
    expect(candidates.indexOf(path.join("/opt/bin", "google-chrome"))).toBeLessThan(
      candidates.indexOf(path.join("/opt/bin", "chromium")),
    );
  });

  it("skips empty PATH entries and duplicate candidates", () => {
    const candidates = systemBrowserCandidates("linux", {}, dirs("", "/bin", ""));
    expect(candidates).not.toContain("google-chrome");
    expect(candidates.filter((candidate) => candidate === path.join("/bin", "chromium"))).toHaveLength(1);
    const duplicated = systemBrowserCandidates("linux", {}, dirs("/bin", "/bin"));
    expect(duplicated.filter((candidate) => candidate === path.join("/bin", "chromium"))).toHaveLength(1);
  });

  it("appends fixed macOS install locations after PATH", () => {
    const candidates = systemBrowserCandidates("darwin", {}, dirs("/usr/bin"));
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    expect(candidates).toContain(chrome);
    expect(candidates).toContain("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    expect(candidates.indexOf(chrome)).toBeGreaterThan(candidates.indexOf(path.join("/usr/bin", "chromium")));
  });

  it("uses Windows install roots for Chrome and Edge", () => {
    const env = { PROGRAMFILES: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
    const candidates = systemBrowserCandidates("win32", env, "");
    expect(candidates).toContain(path.join("C:\\Program Files", "Google/Chrome/Application/chrome.exe"));
    expect(candidates).toContain(path.join("C:\\Program Files", "Microsoft/Edge/Application/msedge.exe"));
    expect(candidates).toContain(path.join("C:\\Users\\me\\AppData\\Local", "Google/Chrome/Application/chrome.exe"));
  });
});
