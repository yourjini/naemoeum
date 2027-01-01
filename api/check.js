// 링크 점검: 저장한 주소가 아직 열리는지 본다.
// GET /api/check?url=https://...  →  { url, state: "ok" | "dead" | "maybe" | "unknown", reason, code }
//  dead    = 없어진 게 확실함 (사이트 없음, 404·410, 종료된 서비스, 삭제 안내 문구)
//  maybe   = 없어졌을 수 있음 (깊은 주소가 첫 화면으로 돌아감 등) → 사람이 열어 보고 고른다
//  unknown = 로그인·봇 차단·시간 초과 등으로 알 수 없음 → 지우지 않는다
const { isPrivateIp } = require("./preview.js");
const dns = require("node:dns").promises;
const net = require("node:net");

const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const TIMEOUT = 6500, MAX_HOPS = 5, MAX_BYTES = 200 * 1024;

// 로그인 없이는 알 수 없는 곳: 읽어 보지 않는다
const LOGIN_HOSTS = /(^|\.)(instagram\.com|facebook\.com|fb\.watch|threads\.net|threads\.com|x\.com|twitter\.com|keep\.naver\.com|cafe\.naver\.com|band\.us|kakao\.com|notion\.so|drive\.google\.com|docs\.google\.com|photos\.google\.com)$/i;
// 삭제·종료 안내 문구 (제목이나 짧은 본문에서 찾는다)
const DEAD_TEXT = /(삭제되었거나\s*존재하지\s*않|존재하지\s*않는\s*(게시물|게시글|글|페이지|포스트|상품|동영상|영상)|삭제된\s*(게시물|게시글|글|포스트|영상|동영상)|(게시물|게시글|글|포스트)이\s*삭제|비공개\s*(게시물|글|포스트)|페이지를\s*찾을\s*수\s*없|요청하신\s*페이지(를|가)\s*(찾을|존재)|서비스가\s*종료|종료된\s*서비스|판매\s*종료된\s*상품|page\s*not\s*found|404\s*not\s*found|this\s*page\s*(isn'?t|is\s*not)\s*available|no\s*longer\s*available|video\s*unavailable|has\s*been\s*(removed|deleted))/i;

const out = (url, state, reason, code) => ({ url, state, reason, code: code || 0 });

async function resolvePublic(u){
  if (!/^https?:$/.test(u.protocol)) return "http/https가 아님";
  if (process.env.NM_ALLOW_PRIVATE === "1") return "";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addrs;
  try { addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address); }
  catch (e){ return /ENOTFOUND|ENODATA|EAI_NONAME/.test(String(e && e.code || e)) ? "NOHOST" : "DNS 오류"; }
  if (!addrs.length) return "NOHOST";
  if (addrs.some(isPrivateIp)) return "내부 주소";
  return "";
}

function ytId(u){
  try { const x = new URL(u); const h = x.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (h === "youtu.be") return x.pathname.slice(1, 12) || null;
    if (h === "youtube.com"){ if (x.searchParams.get("v")) return x.searchParams.get("v"); const m = x.pathname.match(/^\/(shorts|live|embed)\/([\w-]{6,})/); if (m) return m[2]; }
  } catch {} return null;
}

// 네이버 블로그 PC 주소는 틀(frame)만 있어 모바일 주소로 본다
function naverBlogMobile(u){
  const m = u.hostname.match(/^(www\.)?blog\.naver\.com$/i) && u.pathname.match(/^\/([\w-]+)\/(\d{6,})/);
  if (m) return new URL(`https://m.blog.naver.com/${m[1]}/${m[2]}`);
  if (/^(www\.)?blog\.naver\.com$/i.test(u.hostname) && /PostView/i.test(u.pathname)){
    const id = u.searchParams.get("blogId"), no = u.searchParams.get("logNo");
    if (id && no) return new URL(`https://m.blog.naver.com/${id}/${no}`);
  }
  return u;
}

async function readHead(r){
  const chunks = []; let size = 0; const reader = r.body && r.body.getReader ? r.body.getReader() : null;
  if (!reader) return "";
  while (size < MAX_BYTES){ const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString("utf8");
}
const titleOf = html => ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").replace(/\s+/g, " ").trim();
const visibleText = html => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

async function check(url){
  let u; try { u = new URL(url); } catch { return out(url, "dead", "주소가 올바르지 않음"); }
  const startPath = u.pathname + u.search;

  // 네이버 포스트는 2025-04-30 서비스 종료. 블로그로 옮긴 글은 이동되므로 끝까지 따라가 본다
  const wasNaverPost = /(^|\.)post\.naver\.com$/i.test(u.hostname);

  if (LOGIN_HOSTS.test(u.hostname)) return out(url, "unknown", "로그인이 필요한 사이트");

  const yt = ytId(url);
  if (yt){
    try {
      const r = await fetch("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + yt), { headers: { "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT) });
      if (r.ok) return out(url, "ok", "", 200);
      if (r.status === 404 || r.status === 400) return out(url, "dead", "삭제된 영상", r.status);
      if (r.status === 401 || r.status === 403) return out(url, "maybe", "비공개 영상이거나 퍼가기 막힘", r.status);
      return out(url, "unknown", "유튜브 응답 " + r.status, r.status);
    } catch { return out(url, "unknown", "시간 초과"); }
  }

  u = naverBlogMobile(u);
  for (let hop = 0; hop <= MAX_HOPS; hop++){
    const bad = await resolvePublic(u);
    if (bad === "NOHOST") return out(url, "dead", wasNaverPost ? "네이버 포스트 종료" : "사이트가 없어짐");
    if (bad) return out(url, "unknown", bad);
    let r;
    try {
      r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT), headers: { "user-agent": UA, "accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "ko,en;q=0.8" } });
    } catch (e){
      const c = String(e && (e.cause && e.cause.code) || e && e.name || "");
      if (/ENOTFOUND|EAI_NONAME/.test(c)) return out(url, "dead", wasNaverPost ? "네이버 포스트 종료" : "사이트가 없어짐");
      if (/ECONNREFUSED/.test(c)) return out(url, "maybe", "사이트가 응답하지 않음");
      return out(url, "unknown", /Timeout|Abort/i.test(c) ? "시간 초과" : "연결 오류");
    }
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc){ try { u = new URL(loc, u); } catch { return out(url, "unknown", "이동 주소 오류"); } continue; }

    const onPost = /(^|\.)post\.naver\.com$/i.test(u.hostname);
    if (wasNaverPost && (onPost || /(^|\.)naver\.com$/i.test(u.hostname) && u.pathname.length <= 1)) return out(url, "dead", "네이버 포스트 종료", r.status);
    if (r.status === 404 || r.status === 410) return out(url, "dead", "페이지 없음 (" + r.status + ")", r.status);
    if (r.status === 401 || r.status === 403 || r.status === 429) return out(url, "unknown", "사이트가 확인을 막음", r.status);
    if (r.status >= 500) return out(url, "unknown", "사이트 오류 " + r.status, r.status);
    if (!r.ok) return out(url, "unknown", "응답 " + r.status, r.status);

    const type = r.headers.get("content-type") || "";
    if (/html|xml/.test(type)){
      const html = await readHead(r).catch(() => "");
      const t = titleOf(html), txt = visibleText(html);
      // 안내 문구뿐인 짧은 화면이면 확실, 긴 글의 제목에만 있으면(예: '삭제된 글 복구 방법') 사람이 본다
      if (txt.length < 4000 && DEAD_TEXT.test(txt)) return out(url, "dead", "삭제·종료 안내가 나옴", r.status);
      if (DEAD_TEXT.test(t)) return out(url, "maybe", "제목에 삭제·종료 안내", r.status);
      if (/\b(login|signin|nidlogin|accounts\.)/i.test(u.href) && !/\b(login|signin)/i.test(url)) return out(url, "unknown", "로그인 화면으로 이동", r.status);
    } else { r.body && r.body.cancel && r.body.cancel().catch(() => {}); }

    // 깊은 주소였는데 첫 화면으로 돌아왔다면 글이 없어졌을 수 있다
    if (hop > 0 && startPath.length > 1 && u.pathname.replace(/\/+$/, "") === "" && !u.search) return out(url, "maybe", "첫 화면으로 돌아감", r.status);
    return out(url, "ok", "", r.status);
  }
  return out(url, "unknown", "이동이 너무 많음");
}

module.exports = async (req, res) => {
  const raw = (req.query && req.query.url) || new URL(req.url, "http://x").searchParams.get("url") || "";
  res.setHeader("content-type", "application/json; charset=utf-8");
  let result;
  try { result = await check(String(raw)); } catch (e){ result = out(String(raw), "unknown", "확인 오류"); }
  res.setHeader("cache-control", result.state === "unknown" ? "no-store" : "public, s-maxage=21600");
  res.end(JSON.stringify(result));
};
module.exports.check = check;
