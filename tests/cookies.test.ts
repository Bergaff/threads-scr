import { describe, it, expect } from "vitest";
import { parseCookieInput, sealCookies, openCookies, generateKey } from "../src/lib/cookies.js";
import { isPcOnline } from "../src/lib/localService.js";
import { resolveDriveSource, explainHtml } from "../src/config/remote.js";

describe("parseCookieInput", () => {
  it("JSON-экспорт Cookie-Editor, чужие домены отбрасываются", () => {
    const r = parseCookieInput(
      JSON.stringify([
        { name: "sessionid", value: "S1", domain: ".threads.com" },
        { name: "csrftoken", value: "C1", domain: ".threads.com" },
        { name: "ds_user_id", value: "42", domain: "www.threads.com" },
        { name: "_ga", value: "x", domain: ".google.com" },
      ]),
    );
    expect(r.format).toBe("json-array");
    expect(r.cookies).toEqual({ sessionid: "S1", csrftoken: "C1", ds_user_id: "42" });
    expect(r.warnings[0]).toMatch(/других сайтов: 1/);
  });
  it("строка заголовка с префиксом Cookie:", () => {
    const r = parseCookieInput("Cookie: sessionid=abc%3A1; csrftoken=t; ds_user_id=9");
    expect(r.format).toBe("header");
    expect(r.cookies.sessionid).toBe("abc%3A1");
    expect(r.warnings).toEqual([]);
  });
  it("cookies.txt (Netscape)", () => {
    const txt = [
      "# Netscape HTTP Cookie File",
      "#HttpOnly_.threads.com\tTRUE\t/\tTRUE\t1999999999\tsessionid\tSX",
      ".threads.com\tTRUE\t/\tTRUE\t1999999999\tcsrftoken\tCX",
    ].join("\n");
    const r = parseCookieInput(txt);
    expect(r.format).toBe("netscape");
    expect(r.cookies).toEqual({ sessionid: "SX", csrftoken: "CX" });
  });
  it("без sessionid — понятная ошибка", () => {
    expect(() => parseCookieInput("csrftoken=1")).toThrow(/sessionid/);
    expect(() => parseCookieInput("")).toThrow(/Пустое/);
    expect(() => parseCookieInput("[{oops")).toThrow(/JSON/);
  });
});

describe("шифрование cookies", () => {
  const cookies = { sessionid: "S", csrftoken: "C" };
  it("base64-ключ и произвольная строка — оба работают", async () => {
    for (const key of [generateKey(), "просто-длинный-пароль-из-генератора"]) {
      const sealed = await sealCookies(cookies, key);
      expect(sealed.startsWith("v1:")).toBe(true);
      expect(sealed).not.toContain("S\"");
      expect(await openCookies(sealed, key)).toEqual(cookies);
    }
  });
  it("без ключа — открытый JSON, читается обратно; чужой ключ — ошибка", async () => {
    const plain = await sealCookies(cookies);
    expect(await openCookies(plain)).toEqual(cookies);
    const sealed = await sealCookies(cookies, "key-A");
    await expect(openCookies(sealed, "key-B")).rejects.toThrow();
    await expect(openCookies(sealed)).rejects.toThrow(/COOKIE_ENCRYPTION_KEY/);
  });
});

describe("ПК на связи", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  it("пинг за 30 минут — на связи, старше — нет", () => {
    expect(isPcOnline("2026-12-09T11:45:00Z", false, now)).toBe(true);
    expect(isPcOnline("2026-12-09T11:20:00Z", false, now)).toBe(false);
    expect(isPcOnline(null, false, now)).toBe(false);
    expect(isPcOnline(null, true, now)).toBe(true); // задан PROXY_GATEWAY_URL вручную
  });
});

describe("диагностика Google Drive", () => {
  it("ссылка на папку и на Таблицу — понятные ошибки", () => {
    expect(() => resolveDriveSource("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing")).toThrow(/ПАПКУ/);
    expect(() => resolveDriveSource("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit")).toThrow(/Таблица/);
  });
  it("ссылка с /u/0/ тоже разбирается", () => {
    expect(resolveDriveSource("https://drive.google.com/file/u/0/d/1AbCdEfGhIjKlMnOpQr/view")?.id).toBe("1AbCdEfGhIjKlMnOpQr");
  });
  it("страница входа Google → «файл закрыт»", () => {
    expect(explainHtml("<html><title>Google Drive: Sign-in</title></html>", "https://accounts.google.com/ServiceLogin")).toMatch(/Файл закрыт/);
    expect(explainHtml("<html><title>Error 404 (Not Found)</title></html>")).toMatch(/не найден/);
  });
});
