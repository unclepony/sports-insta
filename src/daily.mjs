// 매일 자동 작업. 단계별로 나눠 GitHub Actions 에서 차례로 부른다.
//   node src/daily.mjs build     오늘 게시물 고르기 → 검증 → 카드/릴스 렌더링 → out/media/<날짜>/<id>/, out/today.json
//   node src/daily.mjs publish   공개 URL 확인 → 인스타 게시 → data/state.json 기록 (키 없거나 DRY_RUN=1 이면 미리보기만)
//   node src/daily.mjs insights  최근 게시물 지표·계정 지표·댓글 → data/insights/<날짜>.json
//   node src/daily.mjs report    reports/daily/<날짜>.md 작성 + ops.unclepony.com 보고
// 원칙: 검증에 실패한 게시물은 절대 올리지 않는다. 실패하면 다음 후보로 넘어가고, 다 실패하면 그날은 쉰다(오류 보고).
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { ROOT, brand, daysBetween, readJson, today } from './util.mjs';
import { DAILY_MAX, baseId, candidates, choose, formatFor, loadRaw, postedToday, repeatDays } from './plan.mjs';
import { validatePost } from './validate.mjs';
import { openBrowser, renderCards, renderReel, renderReelFrames } from './render.mjs';
import { clipCandidates, renderClip } from './clip.mjs';
import { accountInsights, igConfig, mediaComments, mediaInsights, publishCarousel, publishLimit, publishReel, recentMedia } from './instagram.mjs';

const date = process.env.RUN_DATE || today();
const STATE = new URL('data/state.json', ROOT);
const TODAY = new URL('out/today.json', ROOT);
const loadState = () => (existsSync(STATE) ? readJson(STATE) : { posted: {}, history: [] });
const saveJson = (url, obj) => writeFile(url, JSON.stringify(obj, null, 1) + '\n');

async function build() {
  const rawDir = new URL(`data/raw/${date}/`, ROOT);
  if (!existsSync(rawDir)) throw new Error(`원본 없음: data/raw/${date} — fetch 먼저`);
  const raw = loadRaw(rawDir);
  const state = loadState();
  let list = candidates(raw, date);
  const format = formatFor(date, state);
  const tried = [];
  const mediaRoot = new URL(`out/media/${date}/`, ROOT);
  await rm(new URL('out/media/', ROOT), { recursive: true, force: true });
  const browser = await openBrowser();
  let result = null;
  try {
    // 저녁 슬롯(매일): 아직 안 올린 투어 결과가 없으면 초이스골프 초보 Q&A 쇼츠(media/clips)를 릴스로 먼저
    // (초보 Q&A 쇼츠가 유튜브에서 반응이 좋음, 2026-10-18). 2026-10-19 사장님 결정: 22시 슬롯에 릴스 1개 더(하루 릴스 최대 2개·게시 4개, 실험 2주).
    const hourKst = (new Date().getUTCHours() + 9) % 24;
    const tourFirst = choose(list, state, date)?.kind === 'tour';
    const todays = postedToday(state, date);
    const reelCap = hourKst >= 21 ? 2 : 1;
    if (hourKst >= 17 && !tourFirst && todays.length < DAILY_MAX && todays.filter((h) => h.format === 'reel').length < reelCap) {
      for (const clip of clipCandidates(state)) {
        try {
          const dir = new URL(`${clip.id}/`, mediaRoot);
          const { files, cover } = await renderClip(clip, dir);
          result = { id: clip.id, kind: 'clip', category: clip.category, series: clip.series, format: 'reel', dir: `${date}/${clip.id}/`, files, cover, caption: clip.caption, warnings: [] };
          break;
        } catch (e) { tried.push({ id: clip.id, errors: [e.message] }); }
      }
    }
    for (let attempt = 0; attempt < 6 && !result; attempt++) {
      const post = choose(list, state, date);
      if (!post) break;
      list = list.filter((p) => p !== post);
      const errors = validatePost(post, rawDir);
      if (errors.length) { tried.push({ id: post.id, errors }); continue; }
      const dir = new URL(`${post.id}/`, mediaRoot);
      try {
        const cards = await renderCards(browser, post, dir);
        const files = format === 'reel' ? [await renderReel(dir, await renderReelFrames(browser, post, dir, cards))] : cards;
        result = { id: post.id, kind: post.kind, category: post.category || null, series: post.series, format, dir: `${date}/${post.id}/`, files, cover: cards[0], caption: post.caption, warnings: post.warnings };
      } catch (e) { tried.push({ id: post.id, errors: [e.message] }); }
    }
  } finally { await browser.close(); }
  // 오늘 한도(DAILY_MAX)를 이미 채웠으면 '쉬어 감'이 아니라 정상(capped) — 오류로 보고하지 않는다
  const capped = !result && postedToday(state, date).length >= DAILY_MAX;
  const out = { date, status: result ? 'built' : capped ? 'capped' : 'skipped', post: result, rejected: tried };
  await mkdir(new URL('out/', ROOT), { recursive: true });
  await saveJson(TODAY, out);
  console.log(result ? `✓ 오늘 게시물: ${result.id} (${result.format}, ${result.files.length}개 파일)` : '✗ 올릴 수 있는 게시물 없음');
  for (const t of tried) console.log(`  거절 ${t.id}: ${t.errors.slice(0, 3).join(' / ')}`);
}

async function waitUrl(url, maxMs = 5 * 60e3) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    try { const r = await fetch(url, { method: 'HEAD' }); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 10e3));
  }
  throw new Error(`공개 URL 에 접근할 수 없음: ${url}`);
}

async function publish() {
  const today = readJson(TODAY);
  if (today.status !== 'built') { console.log('게시할 것 없음'); return; }
  const p = today.post;
  const cfg = igConfig();
  const base = process.env.MEDIA_BASE_URL?.replace(/\/$/, '');
  const urls = p.files.map((f) => `${base}/${p.dir}${f}`);
  if (!cfg || !base || process.env.DRY_RUN === '1') {
    today.status = 'dry-run';
    today.dryRunReason = !cfg ? '인스타 키 없음(IG_USER_ID·IG_ACCESS_TOKEN)' : !base ? 'MEDIA_BASE_URL 없음' : 'DRY_RUN=1';
    if (cfg) {
      // 키가 있으면 게시만 빼고 연결 점검: 공개 URL, 계정, 게시 권한(게시 한도 조회)
      const check = {};
      try { await waitUrl(urls[0], 60e3); check.media = '공개 URL 접근 됨'; } catch (e) { check.media = e.message; }
      try { const a = await accountInsights(cfg); check.account = a.username ? `@${a.username} (팔로워 ${a.followers})` : a.profileError; } catch (e) { check.account = e.message; }
      try { const l = await publishLimit(cfg); check.publish = `게시 권한 있음 (오늘 ${l.used ?? 0}/${l.total ?? '?'})`; } catch (e) { check.publish = `게시 권한 확인 실패: ${e.message}`; }
      today.check = check;
      console.log('연결 점검:', JSON.stringify(check));
    }
    await saveJson(TODAY, today);
    console.log(`미리보기만(${today.dryRunReason}): ${p.id} ${p.format}`);
    return;
  }
  for (const u of urls) await waitUrl(u);
  const limit = await publishLimit(cfg).catch(() => null);
  if (limit?.total && limit.used >= limit.total) throw new Error(`하루 게시 한도 도달 ${limit.used}/${limit.total}`);
  const info = p.format === 'reel'
    ? await publishReel(urls[0], p.caption, cfg, `${base}/${p.dir}${p.cover}`)
    : await publishCarousel(urls, p.caption, cfg);
  const state = loadState();
  state.posted[baseId(p.id)] = today.date;
  if (['pick', 'compare', 'tips'].includes(p.kind)) state.lastGearKind = p.kind;
  state.history.push({ date: today.date, id: p.id, kind: p.kind, category: p.category, format: p.format, mediaId: info.id, permalink: info.permalink });
  await saveJson(STATE, state);
  Object.assign(today, { status: 'published', mediaId: info.id, permalink: info.permalink });
  await saveJson(TODAY, today);
  console.log(`✓ 게시: ${info.permalink}`);
}

async function insights() {
  const cfg = igConfig();
  if (!cfg) { console.log('인스타 키 없음 — 지표 수집 건너뜀'); return; }
  const state = loadState();
  const media = await recentMedia(cfg, 30);
  const posts = [];
  for (const m of media.filter((x) => daysBetween(x.timestamp.slice(0, 10), date) <= 30)) {
    const ours = state.history.find((h) => h.mediaId === m.id);
    posts.push({
      id: m.id, at: m.timestamp, type: m.media_product_type || m.media_type, permalink: m.permalink,
      post: ours?.id || null, kind: ours?.kind || null, category: ours?.category || null, format: ours?.format || null,
      likes: m.like_count ?? null, comments: m.comments_count ?? null,
      ...(await mediaInsights(m.id, cfg)),
      // 릴스 평균 시청 시간(밀리초)·첫 3초 건너뛰기 비율(%, 지원 안 되면 null) — 릴스만
      ...((m.media_product_type === 'REELS') ? await mediaInsights(m.id, cfg, ['ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate']) : {}),
      // 이 게시물에서 프로필 방문·팔로우가 몇 번 나왔는지(지원 안 되면 null) — 최근 7일 게시물만(호출 수 절약)
      ...(daysBetween(m.timestamp.slice(0, 10), date) <= 7 ? await mediaInsights(m.id, cfg, ['profile_visits', 'follows']) : {}),
      recentComments: daysBetween(m.timestamp.slice(0, 10), date) <= 7 ? await mediaComments(m.id, cfg) : undefined,
    });
  }
  const account = await accountInsights(cfg);
  await mkdir(new URL('data/insights/', ROOT), { recursive: true });
  await saveJson(new URL(`data/insights/${date}.json`, ROOT), { date, capturedAt: new Date().toISOString(), account, posts });
  console.log(`지표: 게시물 ${posts.length}개, 팔로워 ${account.followers ?? '?'}`);
  await sendMetrics({ date, account, posts });
}

// ops.unclepony.com/dashboard 로 지표 보내기(POST /api/metrics, unclepony-ops README 형식).
// 게시물 지표는 누적값이라, 전날 저장한 값과의 차이를 '그날 하루 값'으로 보낸다(처음 본 게시물은 누적값 그대로).
async function sendMetrics({ date: day, account, posts }) {
  const url = process.env.OPS_METRICS_URL || process.env.OPS_URL?.replace(/\/api\/report$/, '/api/metrics');
  if (!url || !process.env.OPS_KEY) { console.log('OPS 키 없음 — 대시보드 전송 건너뜀'); return; }
  const dir = new URL('data/insights/', ROOT);
  const prevFile = (await import('node:fs')).readdirSync(dir).filter((f) => f.endsWith('.json') && f < `${day}.json`).sort().at(-1);
  const prev = prevFile ? readJson(new URL(prevFile, dir)) : null;
  const MAP = { reach: 'reach', views: 'views', likes: 'likes', comments: 'comments', saved: 'saves', shares: 'shares' };
  const rows = [], names = [], sums = {};
  for (const p of posts) {
    const before = prev?.posts?.find((x) => x.id === p.id);
    for (const [k, metric] of Object.entries(MAP)) {
      if (typeof p[k] !== 'number') continue;
      const v = Math.max(0, p[k] - (typeof before?.[k] === 'number' ? before[k] : 0));
      rows.push({ day, metric, dim: p.id, value: v });
      sums[metric] = (sums[metric] || 0) + v;
    }
    if (typeof p.ig_reels_avg_watch_time === 'number') rows.push({ day, metric: 'avg_watch_sec', dim: p.id, value: Math.round(p.ig_reels_avg_watch_time / 100) / 10 });
    names.push({ k: p.id, label: p.post || (p.type === 'REELS' ? '릴스' : '게시물'), extra: p.at.slice(0, 10) });
  }
  // 계정 합계: 도달은 계정 지표(그날), 나머지는 게시물 하루 값의 합
  if (typeof account.reach === 'number') rows.push({ day, metric: 'reach', value: account.reach });
  for (const m of ['views', 'likes', 'comments', 'saves', 'shares']) if (sums[m] !== undefined) rows.push({ day, metric: m, value: sums[m] });
  if (typeof account.followers === 'number') rows.push({ day, metric: 'followers', value: account.followers });
  if (typeof account.profile_views === 'number') rows.push({ day, metric: 'profile_visits', value: account.profile_views });
  if (typeof linkTaps(account) === 'number') rows.push({ day, metric: 'link_taps', value: linkTaps(account) });
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-key': process.env.OPS_KEY },
    body: JSON.stringify({ source: 'insta', entity: 'atlgolf', rows, names }) });
  console.log(`대시보드 지표 ${rows.length}줄 전송: ${res.status}`);
}

// 지표를 모은 시각 기준 올린 지 몇 시간
// 인스타 시각(UTC '2026-12-15T16:56:14+0000') → 한국 'MM-DD HH:MM'
function kstAt(at) {
  const t = new Date(String(at).replace(/\+0000$/, 'Z'));
  if (Number.isNaN(t.getTime())) return String(at).slice(0, 10);
  return new Date(t.getTime() + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
}

function ageHours(ins, x) {
  const now = Date.parse(ins.capturedAt || '');
  const at = Date.parse(x.at.replace(/\+0000$/, 'Z'));
  return Number.isFinite(now) && Number.isFinite(at) ? `${Math.max(0, Math.round((now - at) / 3600e3))}시간` : '-';
}

// 릴스 종류별 평균 — 올린 지 48시간 넘은 것만(도달이 거의 다 찬 뒤) 비교해 배분 판단에 쓴다
function kindSummary(ins) {
  const now = Date.parse(ins.capturedAt || '') || Date.now();
  const groups = {};
  for (const x of ins.posts) {
    if ((x.format || (x.type === 'REELS' ? 'reel' : '')) !== 'reel' || !x.kind) continue;
    if (now - Date.parse(x.at.replace(/\+0000$/, 'Z')) < 48 * 3600e3) continue;
    (groups[x.kind] ||= []).push(x);
  }
  const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
  const rows = Object.entries(groups).sort((a, b) => b[1].length - a[1].length).map(([k, xs]) => {
    const seen = xs.filter((x) => x.reach > 0);
    const reach = avg(xs.map((x) => x.reach || 0));
    const skip = avg(seen.map((x) => x.reels_skip_rate).filter((v) => typeof v === 'number'));
    const watch = avg(seen.map((x) => x.ig_reels_avg_watch_time).filter((v) => typeof v === 'number'));
    return `| ${k} | ${xs.length} | ${Math.round(reach)} | ${skip == null ? '-' : skip.toFixed(1) + '%'} | ${watch == null ? '-' : (watch / 1000).toFixed(1) + '초'} | ${xs.reduce((s, x) => s + (x.saved || 0), 0)} | ${xs.reduce((s, x) => s + (x.shares || 0), 0)} |`;
  });
  return rows.length ? `\n## 릴스 종류별 평균 (최근 30개 중 올린 지 48시간 지난 것)\n| 종류 | 편 | 도달 평균 | 첫 3초 건너뛰기 | 평균 시청 | 저장 | 공유 |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n` : '';
}

// 종류별 남은 후보(30일 반복 금지 안) — 10/31 compare·tips 가 다 써서 pick 만 나간 것을 보고서에서 바로 보이게(2026-11-01)
function remainingSummary() {
  try {
    const rawDir = new URL(`data/raw/${date}/`, ROOT);
    if (!existsSync(rawDir)) return '';
    const state = loadState();
    const list = candidates(loadRaw(rawDir), date).filter((p) => p.kind !== 'tour');
    const kinds = [...new Set(list.map((p) => p.kind))];
    const floors = [], nexts = [];
    const addDays = (d, n) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
    // 어제까지 7일(오늘은 아직 덜 올라서 뺌)의 용품 게시 속도
    const week = (state.history || []).filter((h) => h.kind !== 'tour' && daysBetween(h.date, date) >= 1 && daysBetween(h.date, date) <= 7);
    const gearRate = week.length / 7;
    const leftOf = (k) => { const ids = [...new Set(list.filter((p) => p.kind === k).map((p) => baseId(p.id)))]; return ids.filter((id) => !(state.posted?.[id] && daysBetween(state.posted[id], date) < repeatDays(k))).length; };
    const kindsLeft = kinds.filter((k) => leftOf(k) > 0).length || 1;
    const rows = kinds.map((k) => {
      const all = [...new Set(list.filter((p) => p.kind === k).map((p) => baseId(p.id)))];
      const used = all.map((id) => state.posted?.[id]).filter((d) => d && daysBetween(d, date) < repeatDays(k)).sort();
      const next = used.length === all.length && used.length ? addDays(used[0], repeatDays(k)) : '-';
      // 바닥 예상(2026-11-05, in-1105-1): 최근 7일 이 종류 게시 속도로 남은 후보가 다 떨어지는 날(추정 — 검증 실패·투어 게시로 달라질 수 있음)
      const left = all.length - used.length;
      const rate = week.filter((h) => h.kind === k).length / 7;
      // 남은 종류끼리 용품 칸을 나눠 쓴다고 보고 계산(compare·tips 가 바닥나면 pick 이 하루 칸을 다 씀)
      const share = gearRate / kindsLeft;
      const floor = left > 0 && share > 0 ? addDays(date, Math.ceil(left / share)) : '-';
      if (floor !== '-') { floors.push(floor); if (used.length) nexts.push(addDays(used[0], repeatDays(k))); }
      if (next !== '-') nexts.push(next);
      return `| ${k} | ${left} / ${all.length} | ${rate ? rate.toFixed(1) : 0}개 | ${floor} | ${next} |`;
    });
    floors.sort(); nexts.sort();
    const last = floors.at(-1);
    const gap = last && nexts.length && nexts[0] > last ? `\n- ⚠ 추정: ${last}~${addDays(nexts[0], -1)} 사이 올릴 용품 후보가 없을 수 있음(투어 결과만 나감) — 종류 복귀 계획 필요\n` : '';
    // 제목의 반복 금지 일수는 plan.mjs repeatDays 에서 읽음(2026-11-17, in-1117-1 — E7 로 pick 일수가 바뀌어도 보고서가 맞게)
    const days = kinds.map((k) => `${k} ${repeatDays(k)}일`).join(' · ');
    return rows.length ? `\n## 남은 후보 (반복 금지 기간 안에 안 올린 것: ${days})\n| 종류 | 남은 / 전체 | 최근 7일 하루 | 바닥 예상(추정) | 다 썼으면 다시 쓸 수 있는 날 |\n|---|---|---|---|---|\n${rows.join('\n')}\n${gap}` : '';
  } catch (e) { return `\n- 남은 후보 계산 실패: ${e.message}\n`; }
}

async function report() {
  const t = existsSync(TODAY) ? readJson(TODAY) : { status: 'none' };
  const insFile = new URL(`data/insights/${date}.json`, ROOT);
  const ins = existsSync(insFile) ? readJson(insFile) : null;
  const p = t.post;
  const statusText = { published: '게시 완료', 'dry-run': `미리보기만 (${t.dryRunReason})`, built: '만들었지만 게시 단계 미실행', skipped: '올릴 수 있는 게시물 없음 — 쉬어 감', capped: `오늘 한도(${DAILY_MAX}개) 채움`, none: '실행 기록 없음' }[t.status] || t.status;
  const lines = [
    `# 인스타 매일 작업 ${date}: ${statusText}`,
    '',
    ...(t.check ? Object.entries(t.check).map(([k, v]) => `- 점검 ${k}: ${v}`) : []),
    p ? `- 게시물: **${p.series}** (\`${p.id}\`, ${p.format === 'reel' ? '릴스' : `캐러셀 ${p.files.length}장`})` : '- 게시물: 없음',
    t.permalink ? `- 링크: ${t.permalink}` : '',
    ...(p?.warnings || []).map((w) => `- 주의: ${w}`),
    ...(t.rejected || []).map((r) => `- 검증에서 거절: \`${r.id}\` — ${r.errors.slice(0, 2).join(' / ')}`),
    '',
    ins ? `## 계정\n- 팔로워 ${ins.account.followers ?? '?'} · 하루 도달 ${ins.account.reach ?? '?'} · 프로필 방문 ${ins.account.profile_views ?? '?'} · 링크 클릭 ${linkTaps(ins.account) ?? '?'}` : '',
    // 어제 값은 늦은 새벽 수집이면 아직 덜 쌓인 값(10/31: 03시 104 → 다음 날 384) — 수집 시각과 '잠정'을 붙인다(2026-11-02)
    ins?.account?.yesterday ? `- 어제(인스타 집계일 ${ins.account.yesterday.day}): 도달 ${ins.account.yesterday.reach ?? '?'} · 프로필 방문 ${ins.account.yesterday.profile_views ?? '?'} · 링크 클릭 ${linkTaps(ins.account.yesterday) ?? '?'}${yesterdayNote(ins)}` : '',
    ins?.account && 'website' in ins.account ? `- 프로필 링크: ${ins.account.website ?? '확인 못 함'}${ins.account.website && !/utm_source=instagram/.test(ins.account.website) ? ' (우리가 붙인 utm 없음 — 인스타가 링크에 utm_source=ig 를 스스로 붙여 사이트 통계엔 \'캠페인: ig\'(ig / social)로 남음. utm 없이 instagram.com 출처·인스타 앱일 때는 \'인스타그램\', 우리 utm 이면 \'캠페인: instagram\'. 셋을 더해 본다 — golf-price functions/api/hit.js)' : ''}` : '',
    ins?.account && 'biography' in ins.account ? `- 프로필 소개: ${ins.account.biography ? JSON.stringify(ins.account.biography.replace(/\s+/g, ' ').trim()) : '확인 못 함(빈 값 또는 API 오류)'}` : '',
    dailyWeek(),
    funnel30(),
    // 올린 시각은 한국 시간으로 — x.at 은 UTC(+0000)라 앞 10자만 자르면 새벽 게시가 전날로 찍혔다(2026-12-16, state.history 날짜와 어긋남)
    // '올린 뒤'는 지표를 모은 시각 기준 — 몇 시간 안 된 게시물의 도달 0·5 를 급락으로 잘못 읽지 않게(2026-10-31)
    ins?.posts?.length ? `\n## 최근 게시물 (30일)\n| 올린 시각(한국) | 게시물 | 형식 | 올린 뒤 | 도달 | 첫 3초 건너뛰기 | 저장 | 공유 |\n|---|---|---|---|---|---|---|---|\n${ins.posts.slice(0, 10).map((x) => `| ${kstAt(x.at)} | ${x.post || '-'} | ${x.format || x.type} | ${ageHours(ins, x)} | ${x.reach ?? '-'} | ${x.reach > 0 && typeof x.reels_skip_rate === 'number' ? x.reels_skip_rate + '%' : '-'} | ${x.saved ?? '-'} | ${x.shares ?? '-'} |`).join('\n')}` : '',
    ins?.posts?.length ? kindSummary(ins) : '',
    remainingSummary(),
    ins?.posts?.some((x) => x.recentComments?.length) ? `\n## 최근 댓글 (정정 요청 확인용)\n${ins.posts.flatMap((x) => (x.recentComments || []).map((c) => `- ${x.post || x.id}: ${c.text.replace(/\s+/g, ' ').slice(0, 120)}`)).slice(0, 20).join('\n')}` : '',
    '',
    `되돌리기: 게시물 삭제는 \`node src/daily.mjs delete <미디어 ID>\` 또는 인스타 앱에서. 코드 변경은 git revert.`,
  ].filter((l) => l !== '');
  const md = lines.join('\n') + '\n';
  await mkdir(new URL('reports/daily/', ROOT), { recursive: true });
  const reportFile = new URL(`reports/daily/${date}.md`, ROOT);
  // 같은 날 다시 쓸 때 Claude 가 덧붙인 '## 셀프 개선' 절은 지우지 않고 뒤에 그대로 둔다
  const prev = existsSync(reportFile) ? await readFile(reportFile, 'utf8') : '';
  const keep = prev.indexOf('\n## 셀프 개선');
  await writeFile(reportFile, keep >= 0 ? md + prev.slice(keep) : md);
  console.log(md);
  if (process.env.OPS_URL && process.env.OPS_KEY) {
    const kind = t.status === 'skipped' || (t.rejected || []).length ? 'error' : t.status === 'published' ? 'upload' : 'info';
    const r = await fetch(process.env.OPS_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-key': process.env.OPS_KEY },
      body: JSON.stringify({ site: 'sports-insta', kind, title: lines[0].replace(/^# /, ''), body: lines.slice(1).join('\n'), link: t.permalink || '', source: 'GitHub daily' }),
    });
    console.log('ops 보고', r.status);
  }
}

async function remove(id) {
  const cfg = igConfig();
  if (!cfg || !id) throw new Error('사용: IG 키 설정 후 node src/daily.mjs delete <미디어 ID>');
  const { deleteMedia } = await import('./instagram.mjs');
  await deleteMedia(id, cfg);
  console.log(`삭제: ${id}`);
}

const cmd = process.argv[2];
const steps = { build, publish, insights, report, delete: () => remove(process.argv[3]) };
if (!steps[cmd]) { console.error(`사용: node src/daily.mjs ${Object.keys(steps).join('|')}`); process.exit(2); }
await steps[cmd]();

// 최근 7일 하루 값 — 날마다 그다음 날 파일(그날 마지막 수집)의 '어제' 값을 모은다(2026-11-06, in-1106-1).
// 아침 보고의 '어제'는 잠정(11/03: 209 → 494, 11/04: 123 → 286)이라 실험 판정(E6 프로필 방문÷도달)은 이 표로 본다.
function dailyWeek() {
  const add = (d, n) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
  const rows = [];
  let reach = 0, pv = 0, taps = 0, n = 0;
  // 올린 편: state.history 의 date(한국 날짜) 기준 — 예약 지연·게시 실패로 하루 한도(DAILY_MAX)를 못 채운 날을 바로 보려고(2026-12-05, in-1205-1).
  const hist = loadState().history || [];
  const posted = (d) => hist.filter((h) => h.date === d).length;
  for (let i = 7; i >= 1; i--) {
    const day = add(date, -i);
    const f = new URL(`data/insights/${add(day, 1)}.json`, ROOT);
    const y = existsSync(f) ? readJson(f) : null;
    const v = y?.account?.yesterday;
    if (!v || v.day !== day) { rows.push(`| ${day} | - | - | - | ${posted(day)} | 기록 없음 |`); continue; }
    const t = linkTaps(v) ?? 0;
    const m = yesterdayNote(y).match(/수집 (\S+ \S+) KST(?:, 하루 끝난 뒤 (\d+)시간)?/);
    const note = m ? `${m[1]}${m[2] ? ` (${m[2]}시간 뒤${+m[2] < 12 ? ', 잠정' : ''})` : ''}` : '';
    rows.push(`| ${day} | ${v.reach ?? '-'} | ${v.profile_views ?? '-'} | ${t} | ${posted(day)} | ${note || '-'} |`);
    if (typeof v.reach === 'number') { reach += v.reach; pv += v.profile_views || 0; taps += t; n++; }
  }
  if (!n) return '';
  const ratio = reach ? ((pv / reach) * 100).toFixed(2) : '-';
  return `\n## 최근 7일 하루 값 (그날 마지막 수집 기준)\n| 날짜 | 도달 | 프로필 방문 | 링크 클릭 | 올린 편(한국 날짜, 한도 ${DAILY_MAX}) | 수집 |\n|---|---|---|---|---|---|\n${rows.join('\n')}\n- ${n}일 합: 도달 ${reach} · 프로필 방문 ${pv} (${ratio}%) · 링크 클릭 ${taps}\n- 날짜 주의: 11월 2건은 인스타 집계일이 사이트 통계('캠페인: ig') 날짜보다 하루 앞서 찍혔다(링크 클릭 11/12↔사이트 11/13, 11/16↔11/17). 한국 하루로 물어도 인스타가 미국 서부 시간 하루(겨울 KST 17시, 여름 16시에 끊김)로 묶는 것으로 추정. 사이트와 맞춰 볼 때는 같은 날·다음 날을 둘 다 본다(12/12·12/13 클릭은 같은 날 사이트 방문과 맞음 — 17시 전 클릭만 하루 밀리는 것으로 추정).\n`;
}

// 30일 깔때기: 인스타 링크 클릭(인스타 집계일) → 사이트 인스타 방문(다음 KST 날짜) → 쿠팡 이동 — 2026-11-21 in-1121-1.
// 사이트 쪽은 golf-price data/stats 의 by.ref·by.outref 에서 '캠페인: ig' + '인스타그램' + '캠페인: instagram' 을 더한다(refurl·refland 는 같은 방문의 다른 분해라 더하지 않음).
// golf-price 는 Actions 에선 ./golf-price(checkout path), 컴퓨터·클라우드에선 옆 폴더. 없으면 인스타 쪽만 적는다. 읽기만 한다.
function funnel30() {
  const add = (d, n) => new Date(new Date(`${d}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);
  const gp = [process.env.GOLF_PRICE_DIR, 'golf-price', '../golf-price'].filter(Boolean).map((d) => new URL(`${d.replace(/\/$/, '')}/data/stats/`, ROOT)).find((u) => existsSync(u));
  const IG = ['캠페인: ig', '인스타그램', '캠페인: instagram'];
  let n = 0, reach = 0, pv = 0, taps = 0, visits = 0, outs = 0, statDays = 0;
  const hits = [], land = {}, seen = {};
  for (let i = 30; i >= 1; i--) {
    const day = add(date, -i);
    const f = new URL(`data/insights/${add(day, 1)}.json`, ROOT);
    const v = existsSync(f) ? readJson(f)?.account?.yesterday : null;
    const t = v?.day === day ? linkTaps(v) ?? 0 : 0;
    if (v?.day === day && typeof v.reach === 'number') { n++; reach += v.reach; pv += v.profile_views || 0; taps += t; }
    let vis = 0, out = 0;
    const sf = gp && new URL(`${add(day, 1)}.json`, gp);
    if (sf && existsSync(sf)) {
      statDays++;
      const by = readJson(sf).by || {};
      vis = IG.reduce((s, k) => s + (by.ref?.[k] || 0), 0);
      out = IG.reduce((s, k) => s + (by.outref?.[k] || 0), 0);
      visits += vis; outs += out;
      // 인스타 손님이 처음 들어온 쪽(refland)과 둘러본 쪽(act) — 다음 수를 고를 때 '어디로 들어와 어디서 멈췄나'를 보려고(2026-12-17 낮 관제탑).
      for (const [key, c] of Object.entries(by.refland || {})) { const [r, path] = key.split('|'); if (IG.includes(r) && path) land[path] = (land[path] || 0) + c; }
      for (const [key, c] of Object.entries(by.act || {})) { const [r, path] = key.split('|'); if (IG.includes(r) && path) seen[path] = (seen[path] || 0) + c; }
    }
    // 같은 KST 날짜 사이트 방문도 같이 적는다(2026-12-17 낮 관제탑): 11월 두 건은 다음 날에 짝이 맞았지만 12/12·12/13 클릭은 같은 날(12/12·12/13) 방문과 맞았다.
    // 인스타 하루가 미국 서부 자정(KST 17시)에 끊긴다고 보면(추정) 17시 전 클릭은 다음 날, 17시 뒤 클릭은 같은 날로 보인다 → 하루 밀기 하나로는 '짝 안 맞음'을 잘못 낸다.
    const sf0 = gp && new URL(`${day}.json`, gp);
    const vis0 = sf0 && existsSync(sf0) ? IG.reduce((s, k) => s + ((readJson(sf0).by || {}).ref?.[k] || 0), 0) : null;
    if (t || vis || out || vis0) hits.push(`| ${day} → ${add(day, 1)} | ${t} | ${vis0 ?? '-'} | ${sf && existsSync(sf) ? vis : '-'} | ${sf && existsSync(sf) ? out : '-'} |`);
  }
  if (!n) return '';
  // 기간을 적어 둔다(2026-11-22 in-1122-1): 창이 매일 하루씩 밀려 전날 보고와 방문 수가 달라지는 이유(예: 10/23 1방문이 빠짐)가 보이게.
  const site = gp ? `사이트 인스타 방문 ${visits} → 쿠팡 이동 ${outs} (사이트 통계 ${statDays}일)` : '사이트 통계 없음(golf-price 폴더를 못 찾음)';
  const span = `인스타 집계일 ${add(date, -30)}~${add(date, -1)}(값 있는 날 ${n}일) · 사이트 날짜 ${add(date, -29)}~${date}(파일 ${statDays}일, 오늘 파일은 수집 시각까지만)`;
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p, c]) => `${p} ${c}`).join(' · ') || '-';
  const paths = gp && visits ? `- 인스타 손님이 들어온 쪽: ${top(land)}\n- 인스타 손님이 둘러본 쪽(조작 수): ${top(seen)}\n` : '';
  return `\n## 30일 깔때기 (인스타 → 초이스골프 → 쿠팡)\n- 인스타 ${n}일: 도달 ${reach} → 프로필 방문 ${pv} (${reach ? ((pv / reach) * 100).toFixed(2) : '-'}%) → 링크 클릭 ${taps} → ${site}\n${hits.length ? `| 인스타 집계일 → 다음 날 | 링크 클릭 | 사이트 인스타 방문(같은 날) | 사이트 인스타 방문(다음 날) | 쿠팡 이동(다음 날) |\n|---|---|---|---|---|\n${hits.join('\n')}\n` : '- 링크 클릭·인스타 방문이 있던 날 없음\n'}${paths}- 사이트 방문 = golf-price 통계 ref 의 '캠페인: ig'+'인스타그램'+'캠페인: instagram', 쿠팡 이동 = outref 같은 칸. 합계는 다음 날로 맞춘 값이다. 짝은 같은 날·다음 날 둘 다 본다(인스타 하루가 KST 17시에 끊기는 것으로 추정 — 11월 2건은 다음 날, 12/12·12/13 2건은 같은 날에 맞음).\n- 기간: ${span}\n`;
}

// 프로필 링크 클릭 = profile_links_taps(연락처 버튼 등) + website_clicks(소개의 사이트 링크) — 2026-11-20 in-1120-1.
// 전에는 `profile_links_taps ?? website_clicks` 라 profile_links_taps 가 0(숫자)이면 website_clicks(11/12 1·11/16 2)가 가려져 보고·대시보드에 0으로 나갔다.
// profile-rate.mjs·profile-by-kind.mjs 와 같은 셈. 둘 다 없으면 null.
function linkTaps(a) {
  if (!a) return null;
  const v = [a.profile_links_taps, a.website_clicks].filter((x) => typeof x === 'number');
  return v.length ? v.reduce((s, x) => s + x, 0) : null;
}

// 어제 하루 값의 수집 시각(KST)과, 하루가 끝난 뒤 24시간이 안 됐으면 '잠정' 표시
function yesterdayNote(ins) {
  const day = ins?.account?.yesterday?.day;
  const at = Date.parse(ins?.capturedAt || '');
  if (!day || !Number.isFinite(at)) return '';
  const dayEnd = Date.parse(`${day}T15:00:00Z`); // 다음 날 00:00 KST
  const kst = new Date(at + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ').replace('-', '/');
  const h = Math.floor((at - dayEnd) / 3600e3);
  return h < 24 ? ` (수집 ${kst} KST, 하루 끝난 뒤 ${h}시간 — 잠정, 다음 수집에서 늘 수 있음)` : ` (수집 ${kst} KST)`;
}
