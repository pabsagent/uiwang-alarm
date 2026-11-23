/* 의왕의힘 알림 도우미 — GitHub가 5분마다 실행합니다.
   0) 회원 전체 알림은 FCM 주제 'all'로 한 번에 보냄 (승인 회원·관리자 기기를 주제에 가입시킴)
   1) 공지·일정(board): 새 글 · 하루 전 오전 9시 · 당일 오전 9시 · 1시간 전 · 회의록 → 승인 회원 전체
   2) 유세: 등록 직후 동행 모집 → 회원 전체 / 전날 오후 8시 · 집결 1시간 전 → 동행 신청자
   3) 가입 신청 → 최고 관리자와 검토자에게만
   4) 위원장 블로그·페이스북 새 글 → 회원 전체 (30분마다 자동 가져오기, 홈 ‘위원장 소식’)
   5) 관리자가 요청한 회원 비밀번호 초기화
   6) 가입 승인 → 승인된 본인에게 ‘승인 완료’ 알림 (누르면 사이트가 열리고 홈 화면 설치 안내가 나옴) */
const admin = require('firebase-admin');
const crypto = require('crypto');
const { kstDay, needsRecount, leaderStats, whenText, bundlePush, dueStage, supSplit, topicTarget, pushPayload, groupIdx, redact, FB_VER, safeSnsUrl, isoOf, parseRss, fbPost, pickNew } = require('./lib');

if (!process.env.FIREBASE_SERVICE_ACCOUNT) { console.error('FIREBASE_SERVICE_ACCOUNT 비밀 값이 없습니다. 안내서 9단계를 확인하세요.'); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const WD = ['일','월','화','수','목','금','토'];
const kst = (date, time) => Date.parse(`${date}T${time}:00+09:00`);
const NOW = Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function roles(){ const s = await db.doc('roles/main').get(); const d = s.exists ? s.data() : {}; return { owner: d.owner || '', admins: d.admins || [], reviewers: d.reviewers || [] }; }

/* 받는 사람들의 기기로 보냅니다. 끊긴 기기는 정리합니다. */
async function pushTo(uids, title, body, view, tag){
  uids = [...new Set(uids.filter(Boolean))];
  if (!uids.length) return 0;
  const owners = [], tokens = [];
  for (let i = 0; i < uids.length; i += 30){
    const snap = await db.collection('tokens').where(admin.firestore.FieldPath.documentId(), 'in', uids.slice(i, i + 30)).get();
    snap.forEach(d => (d.data().tokens || []).forEach(t => { tokens.push(t); owners.push(d.id); }));
  }
  if (!tokens.length) return 0;
  let sent = 0;
  for (let i = 0; i < tokens.length; i += 500){
    const batch = tokens.slice(i, i + 500);
    const res = await admin.messaging().sendEachForMulticast(Object.assign({ tokens: batch }, pushPayload(title, body, view, tag)));
    sent += res.successCount;
    for (let k = 0; k < res.responses.length; k++){
      const c = res.responses[k].error && res.responses[k].error.code;
      if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token')
        await db.doc('tokens/' + owners[i + k]).update({ tokens: admin.firestore.FieldValue.arrayRemove(batch[k]) }).catch(() => {});
    }
  }
  return sent;
}
/* 0) FCM 주제 'all': 회원 전체 알림을 한 번에 보냄 (회원·기기 수와 상관없이 읽기 거의 0)
   - 사이트가 기기 토큰을 저장할 때 tokens/{uid}.topic = false → 여기서 승인 회원·관리자면 주제에 가입시키고 topic = true
   - 가입 대기는 'wait'(승인 알림 때 다시 false로 돌려 가입), 삭제·거절은 'out'
   - 처음 한 번은 config/main.topicBackfilled가 없으므로 기존 토큰 전체를 가입시킴 (이 실행의 알림부터 빠지는 사람 없게 맨 먼저 실행) */
const FieldPath = admin.firestore.FieldPath;
async function memberMap(uids){
  const out = {};
  for (let i = 0; i < uids.length; i += 30){
    const s = await db.collection('members').where(FieldPath.documentId(), 'in', uids.slice(i, i + 30)).get();
    s.forEach(d => { out[d.id] = d.data(); });
  }
  return out;
}
/* 토큰 문서들을 보고: 승인 회원·관리자면 주제 가입, 아니면 주제에서 뺌(전에 가입돼 있었을 수 있으므로 늘 뺌)
   표시(topic)는 가입·탈퇴가 끝난 뒤, 그사이 사이트가 새 토큰을 더했으면(문서가 바뀜) 배치가 실패해 다음 실행에 다시 함 */
async function subscribeDocs(docs, r){
  const mem = await memberMap(docs.map(d => d.id)), join = [], owner = [], leave = [], b = db.batch();
  for (const d of docs){
    const t = topicTarget(mem[d.id] || null, d.id, r), toks = d.data().tokens || [];
    if (t === 'in'){ join.push(...toks); toks.forEach(() => owner.push(d.ref)); } else leave.push(...toks);
    b.update(d.ref, { topic: t === 'in' ? true : t }, { lastUpdateTime: d.updateTime });
  }
  let n = 0;
  const dead = [];
  for (let i = 0; i < join.length; i += 1000){
    const res = await admin.messaging().subscribeToTopic(join.slice(i, i + 1000), 'all'); n += res.successCount;
    (res.errors || []).forEach(x => { const c = x.error && x.error.code; if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token') dead.push([owner[i + x.index], join[i + x.index]]); });
  }
  for (let i = 0; i < leave.length; i += 1000) await admin.messaging().unsubscribeFromTopic(leave.slice(i, i + 1000), 'all');
  await b.commit();
  for (const [ref, t] of dead) await ref.update({ tokens: admin.firestore.FieldValue.arrayRemove(t) }).catch(() => {});   // 끊긴 기기 토큰 정리
  return n;
}
/* 기존 기기 전체를 다 가입시키기 전에는 주제로 보내지 않음 (sendAll이 멈추고, 각 알림은 표시를 남기지 않아 다음 실행에 다시 감) */
let topicReady = false;
async function topicSync(){
  const r = await roles(), cfgRef = db.doc('config/main'), cfg = await cfgRef.get(), c = cfg.exists ? cfg.data() : {};
  if (!c.topicBackfilled){
    /* 처음 한 번: 기존 토큰 전체. 한 실행에 최대 40쪽(12,000개), 어디까지 했는지 topicBackfillAfter에 남겨 이어서 함 */
    let after = c.topicBackfillAfter || '', n = 0;
    for (let page = 0; page < 40; page++){
      let q = db.collection('tokens').orderBy(FieldPath.documentId()).limit(300); if (after) q = q.startAfter(after);
      const s = await q.get();
      if (s.empty){ await cfgRef.set({ topicBackfilled: true }, { merge: true }); topicReady = true; log('주제 가입(처음, 기존 기기 전체) 끝', n + '대'); return; }
      const todo = s.docs.filter(d => d.data().topic !== true);
      if (todo.length) n += await subscribeDocs(todo, r);
      after = s.docs[s.docs.length - 1].id;
      await cfgRef.set({ topicBackfillAfter: after }, { merge: true });
      if (s.size < 300){ await cfgRef.set({ topicBackfilled: true }, { merge: true }); topicReady = true; log('주제 가입(처음, 기존 기기 전체) 끝', n + '대'); return; }
    }
    log('주제 가입(처음) 진행 중', n + '대 · 다음 실행에 이어서');
    return;
  }
  topicReady = true;
  const s = await db.collection('tokens').where('topic', '==', false).limit(300).get();
  if (s.empty) return;
  const n = await subscribeDocs(s.docs, r);
  if (n) log('주제 가입', n + '대');
}
/* 하루 1번: ① 삭제·거절·다시 심사(대기)가 된 회원의 기기를 주제에서 뺌 (관리자는 그대로)
   ② 빠져 있던 기기('out'·'wait') 중 지금 승인 회원·관리자인 사람(복구 등)은 다시 가입 대상으로(topic=false) */
async function topicOut(){
  const st = await db.doc('stats/main').get();
  if (!needsRecount(st.exists ? st.data().topicOutDay : undefined, NOW)) return;
  const r = await roles(), gone = await db.collection('members').where('status', 'in', ['deleted', 'rejected', 'pending']).get();
  const mem = {}; gone.forEach(d => { mem[d.id] = d.data(); });
  const ids = Object.keys(mem).filter(id => topicTarget(mem[id], id, r) !== 'in');
  let n = 0;
  for (let i = 0; i < ids.length; i += 30){
    const s = await db.collection('tokens').where(FieldPath.documentId(), 'in', ids.slice(i, i + 30)).get();
    for (const d of s.docs){
      if (d.data().topic !== true) continue;
      const toks = d.data().tokens || [];
      if (toks.length) n += (await admin.messaging().unsubscribeFromTopic(toks, 'all')).successCount;
      await d.ref.update({ topic: topicTarget(mem[d.id], d.id, r) });
    }
  }
  const off = await db.collection('tokens').where('topic', 'in', ['out', 'wait']).get();
  const back = await memberMap(off.docs.map(d => d.id));
  let m = 0;
  for (const d of off.docs) if (topicTarget(back[d.id] || null, d.id, r) === 'in'){ await d.ref.update({ topic: false }); m++; }
  await db.doc('stats/main').set({ topicOutDay: kstDay(NOW) }, { merge: true });
  if (n || m) log('주제 정리', '탈퇴 ' + n + '대', '다시 가입 대상 ' + m + '명');
}
/* 회원 전체 알림: 주제로 한 번 */
async function sendAll(title, body, view, tag){
  if (!topicReady) throw new Error('기존 기기를 아직 ‘전체’ 주제에 다 넣지 못해 보내지 않음 (다음 실행에 다시)');
  await admin.messaging().send(Object.assign({ topic: 'all' }, pushPayload(title, body, view, tag)));
  return 1;
}

/* 1) 공지·일정(board) — 같은 때 보낼 알림은 1개로 묶음 (제목은 오늘과 가장 가까운 일정, 나머지는 ‘외 N건’)
   ① 새 글(pendingNew) ② 미리 알림(하루 전 9시·당일 9시·1시간 전, dueStage) ③ 회의록(pendingMinutes)
   보낸 뒤에 표시함 (보내다 실패하면 다음 실행에 다시) */
const NOTICE_LABEL = { d1: '내일', d0: '오늘', h1: '1시간 뒤' };
async function boardJob(){
  const send = async (label, items, tag) => { const p = bundlePush(label, items); if (!p) return;
    await sendAll(p.title, p.body, 'board', 'board-' + tag + '-' + NOW); log('공지·일정', label, items.length + '건', '전체 주제'); };
  const item = x => ({ title: x.title || '', sub: x.atMs ? whenText(x, x.atMs) : '날짜 없는 공지', at: x.atMs || Number.MAX_SAFE_INTEGER });

  const fresh = await db.collection('board').where('pendingNew', '==', true).get();
  await send('새 공지', fresh.docs.map(d => item(d.data())), 'new');
  for (const d of fresh.docs) await d.ref.update({ pendingNew: false });

  const soon = await db.collection('board').where('atMs', '>', NOW).get();
  const groups = { d1: [], d0: [], h1: [] }, updates = [];
  for (const d of soon.docs){ const x = d.data(), r = dueStage(x, NOW);
    if (r.send) groups[r.send].push(item(x));
    if (r.mark.length) updates.push([d.ref, Object.fromEntries(r.mark.map(k => ['sent.' + k, true]))]); }
  for (const k of Object.keys(groups)) await send(NOTICE_LABEL[k], groups[k], k);
  for (const [ref, upd] of updates) await ref.update(upd);

  const mins = await db.collection('board').where('pendingMinutes', '==', true).get();
  await send('회의록', mins.docs.map(d => item(d.data())), 'min');
  for (const d of mins.docs) await d.ref.update({ pendingMinutes: false });
}

/* 2) 유세 */
/* 동행 모집 알림은 여러 개를 한꺼번에 올려도 1개로 묶음 (가장 가까운 활동이 제목).
   동행 신청자에게 가는 ‘전날 저녁·1시간 뒤 집결’ 알림은 사람마다 중요한 알림이라 지금처럼 활동마다 따로 */
async function rallies(){
  const snap = await db.collection('rallies').where('atMs', '>', NOW - 6 * 3600000).get();
  const recruit = [], created = [];
  for (const d of snap.docs){
    const r = d.data(); const sent = r.sent || {}; const upd = {};
    if (r.law){ if (!sent.created) await d.ref.update({ 'sent.created': true }); continue; }   // 법정 일정은 동행 모집 알림을 보내지 않음
    const meet = r.meetMs || r.atMs;
    if (!sent.created){
      if (r.atMs > NOW){
        const [y, m, dd] = r.date.split('-').map(Number); const w = WD[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()];
        recruit.push({ title: r.place, sub: `${m}.${dd}(${w}) ${r.start} ${r.type || ''} · 필요 ${r.need || 0}명 — 동행 신청해 주세요`, at: r.atMs });
      }
      created.push(d.ref);   // 모집 알림을 보낸 뒤 표시
    }
    const crew = r.crew || [];
    const st = [
      { k: 'eve', t: kst(r.date, '20:00') - 86400000, title: '[내일 활동 동행] ' + r.place, body: `${r.meetAt || r.start} 집결 · ${r.meetPlace || r.place}` + (r.items ? ` · 준비물: ${r.items}` : '') },
      { k: 'h1', t: meet - 3600000, title: '[1시간 뒤 집결] ' + r.place, body: `${r.meetAt || r.start} · ${r.meetPlace || r.place}` },
    ].filter(x => x.t < meet);
    const due = st.filter(x => x.t <= NOW && !sent[x.k] && NOW < meet);
    if (due.length){
      const x = due[due.length - 1];
      if (crew.length){ const c = await pushTo(crew, x.title, x.body, 'rally', 'rally-' + d.id); log('활동 동행', r.place, x.k, c + '대'); }
      due.forEach(y => { upd['sent.' + y.k] = true; });
    }
    if (Object.keys(upd).length) await d.ref.update(upd);
  }
  const p = bundlePush('활동 동행 모집', recruit);
  if (p){ await sendAll(p.title, p.body, 'rally', 'rally-new-' + NOW); log('활동 모집', recruit.length + '건', '전체 주제'); }
  for (const ref of created) await ref.update({ 'sent.created': true });
}

/* 3) 가입 신청 */
async function applicants(){
  const snap = await db.collection('members').where('notified', '==', false).get();
  if (snap.empty) return;
  const r = await roles();
  for (const d of snap.docs){
    const m = d.data();
    if (m.status === 'pending'){
      const c = await pushTo([r.owner, ...r.reviewers], '새 회원 가입 신청', `${m.name || ''}님 (${m.dong || ''}) — 승인 또는 불가를 선택해 주세요`, 'review', 'apply-' + d.id);
      log('가입 신청', m.name, c + '대');
    }
    await d.ref.update({ notified: true });
  }
}

/* 6) 가입 승인 알림 → 본인 */
async function welcomes(){
  const snap = await db.collection('members').where('welcomed', '==', false).get();
  for (const d of snap.docs){
    const m = d.data();
    if (m.status === 'approved'){
      const where = m.area ? ` · ${m.area}${m.lead ? ' 대표' : ''}로 배치되었습니다` : '';
      const c = await pushTo([d.id], '의왕의힘 회원이 되셨습니다', `${m.name || ''}님 환영합니다${where}. 눌러서 앱을 홈 화면에 설치해 주세요.`, 'roadmap', 'welcome-' + d.id);
      log('가입 승인 알림', m.name, c + '대');
      await db.doc('tokens/' + d.id).set({ topic: false }, { merge: true });   // 다음 실행에 ‘전체’ 주제 가입
    }
    await d.ref.update({ welcomed: true });
  }
}

/* 7) 추천 의견: 신청이 들어오면 추천인에게 요청, 추천인이 쓰면 최고 관리자·검토자에게 알림 */
async function referralsJob(){
  const r = await roles();
  const ask = await db.collection('referrals').where('notified', '==', false).get();
  for (const d of ask.docs){ const x = d.data();
    const c = await pushTo([x.ref], '추천 의견을 부탁드립니다', `${x.name || '신청자'}님이 회원님의 추천으로 가입을 신청했습니다. 눌러서 추천 사유와 활동 사진을 올려 주세요.`, 'review', 'ref-' + d.id);
    await d.ref.update({ notified: true }); log('추천 의견 요청', x.name, c + '대'); }
  const got = await db.collection('referrals').where('reasonNew', '==', true).get();
  for (const d of got.docs){ const x = d.data();
    const c = await pushTo([r.owner, ...r.reviewers], '추천 의견이 도착했습니다', `${x.refName || '추천인'}님이 ${x.name || '신청자'}님 추천 사유를 보냈습니다.`, 'review', 'refok-' + d.id);
    await d.ref.update({ reasonNew: false }); log('추천 의견 도착', x.name, c + '대'); }
}
/* 9) 비밀번호 찾기 요청 → 최고 관리자·공동 관리자·검토자에게 알림 */
async function pwHelpJob(){
  const snap = await db.collection('pwHelp').where('notified', '==', false).get(); if (snap.empty) return;
  const r = await roles();
  for (const d of snap.docs){ const x = d.data();
    const c = await pushTo([r.owner, ...r.admins, ...r.reviewers], '비밀번호 찾기 요청', `${x.name || '회원'}님(${x.loginId || ''})이 비밀번호를 잊었다고 요청했습니다. 눌러서 처리해 주세요.`, 'admin', 'pw-' + d.id);
    await d.ref.update({ notified: true }); log('비밀번호 찾기', x.name, c + '대'); }
}
/* 8) 첫 화면 숫자 다시 세기 (함께하는 시민) — count()는 1,000명당 읽기 1건이라 매번 함 */
async function statsJob(){
  const n = (await db.collection('supporters').count().get()).data().count;
  const st = await db.doc('stats/main').get();
  await db.doc('stats/main').set({ supporters: n, countedAt: new Date().toISOString() }, { merge: true });
  /* 리더 33인 모집 현황 (가입 링크가 리더/일반 신청서 중 무엇을 열지 정함)
     회원 전체를 5분마다 읽으면 무료 한도가 바닥나므로, 한국 날짜로 하루 1번 리더 후보만 읽음.
     평소에는 관리자 화면이 승인·배치할 때 public/stats를 바로 고침 */
  if (!needsRecount(st.exists ? st.data().countedDay : undefined, NOW) && st.exists && st.data().membersAt !== undefined) return;   // 알림 도우미가 한 번도 세지 않았으면(7C 처음) 오늘 이미 셌어도 다시 셈
  const [byGrade, byArea] = await Promise.all([
    db.collection('members').where('grade', 'in', ['leader', 'chair', 'head', 'sec']).get(),
    db.collection('members').where('area', '!=', '').get(),
  ]);
  const docs = [...new Map([...byGrade.docs, ...byArea.docs].map(d => [d.id, { id: d.id, data: d.data() }])).values()];
  const { leaders, lr } = leaderStats(docs, await roles());
  await db.doc('public/stats').set({ leaders, lr, at: new Date().toISOString() });
  /* 7C: 회원 수(승인)·시민 링크 가입 회원 수, 단체별 이름 목록 — 회원이 스스로 고친 이름도 하루 1번 반영 */
  const [mc, vc] = await Promise.all([
    db.collection('members').where('status', '==', 'approved').count().get(),
    db.collection('members').where('status', '==', 'approved').where('viaSup', '==', true).count().get()]);
  /* 숫자를 먼저 씀 (단체 목록에서 오류가 나도 다음 실행이 비싼 셈을 되풀이하지 않게) */
  await db.doc('stats/main').set({ countedDay: kstDay(NOW), members: mc.data().count, viaSup: vc.data().count, membersAt: new Date().toISOString() }, { merge: true });
  const cfg = await db.doc('config/main').get(), gs = ((cfg.exists && cfg.data().groups) || []).filter(g => typeof g === 'string' && g);
  for (const g of gs){
    try {
      const s = await db.collection('members').where('groups', 'array-contains', g).get();
      await db.doc('groupsIdx/g_' + encodeURIComponent(g)).set(Object.assign(groupIdx(s.docs.map(d => Object.assign({ id: d.id }, d.data())), g), { name: g, at: new Date().toISOString() }));
    } catch (e){ log('단체 이름 목록 실패', g, e.message); }
  }
  log('리더 숫자 다시 셈', leaders + '명', '승인 회원 ' + mc.data().count + '명', '단체 ' + gs.length + '개');
}

/* 10) 옛 함께하는 시민 문서(문서 이름 = 전화번호) → 가린 번호 문서 + supKeys. 원본은 supportersOld에 백업.
   이미 같은 번호의 supKeys가 있으면(중복 등록) 새 문서를 만들지 않고 백업만. 옛 문서가 없으면 읽기 1건으로 끝남 */
async function supMigrateJob(){
  const snap = await db.collection('supporters').orderBy(admin.firestore.FieldPath.documentId()).startAt('01').endBefore('02').limit(300).get();
  let moved = 0, dup = 0;
  for (const d of snap.docs){
    const r = supSplit(d.id, d.data()); if (!r) continue;
    // 백업 이름에 시각을 붙여 같은 번호가 다시 옮겨져도 앞 백업을 덮어쓰지 않음.
    // 옛 문서는 읽은 뒤 바뀌지 않았을 때만 지움(그사이 회원이 지웠으면 이번 일괄 작업 전체가 취소됨)
    const backup = bt => { bt.set(db.doc('supportersOld/' + d.id + '_' + NOW), d.data()); bt.delete(d.ref, { lastUpdateTime: d.updateTime }); };
    const ref = db.collection('supporters').doc(), bt = db.batch();
    bt.set(ref, r.sup); bt.set(db.doc('supLinks/' + ref.id), r.link);
    bt.create(db.doc('supKeys/' + r.key), Object.assign({}, r.keyDoc, { sup: ref.id }));   // 이미 있으면(중복 등록) 실패
    backup(bt);
    try { await bt.commit(); moved++; }
    catch (e){
      if (e.code !== 6) throw e;   // 6 = ALREADY_EXISTS: 같은 번호가 이미 새 명단에 있음 → 새 문서 없이 백업만
      const b2 = db.batch(); backup(b2); await b2.commit(); dup++;
    }
  }
  if (moved || dup) log('시민 옮김', moved + '건', '(중복 ' + dup + '건)');
}

/* 4) 위원장 SNS: 블로그 RSS · 페이스북 페이지 → snsposts/{blog_글번호 | fb_글ID} (30분마다) → 회원에게 '공유해 주세요' 알림
   설정·상태는 fbconfig/main (최고 관리자만 읽고 씀): blogId · pageId · token · ver(선택) · blogLastRun/blogLastError · fbLastRun/lastRun/lastError
   blogSeen/fbSeen = 지금까지 저장한 가장 새 글 시각 — 매번 RSS 50개를 다시 쓰려 하지 않게 */
const SNS_GAP = 25 * 60000;
let _snsCfg = null;   // 한 번 실행에 한 번만 읽음 (블로그·페이스북·옮기기가 같이 씀)
const snsCfg = async () => { if (!_snsCfg){ const ref = db.doc('fbconfig/main'), s = await ref.get(); _snsCfg = { ref, d: s.exists ? s.data() : {} }; } return _snsCfg; };
const newest = (items, from) => items.reduce((m, x) => (x.postedAt > m ? x.postedAt : m), from || '');
const errText = e => String((e && e.message) || e).slice(0, 300);
/* 문서 이름이 글 번호라 create는 한 번만 성공 (실행이 겹쳐도 같은 글을 두 번 저장·알림하지 않음) */
async function saveSns(items){
  let n = 0;
  for (const x of items){
    try {
      await db.doc('snsposts/' + x.id).create({ src: x.id.startsWith('fb_') ? 'fb' : 'blog', url: x.url, title: x.title, thumb: x.thumb, postedAt: x.postedAt, notified: x.notified, createdAt: new Date().toISOString() });
      n++;
    } catch (e){ if (e.code !== 6) throw e; }   // 6 = 이미 있음
  }
  return n;
}
/* 첫 화면 SNS 줄 ‘N’ 표시용: 출처별 가장 새 글을 public/sns에 (누구나 읽는 문서, 새 글이 있을 때만 씀) */
async function markNew(key, pick){
  if (!pick.length) return;
  const top = pick.reduce((m, x) => (x.postedAt > m.postedAt ? x : m), pick[0]);
  await db.doc('public/sns').set({ [key]: { url: top.url, at: top.postedAt, title: Array.from(top.title).slice(0, 60).join('') } }, { merge: true });
}
async function blog(){
  const { ref, d } = await snsCfg();
  if (d.blogLastRun && NOW - Date.parse(d.blogLastRun) < SNS_GAP) return;
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(d.blogId || '') ? d.blogId : 'choikisik007';
  const at = new Date().toISOString();
  try {
    const res = await fetch('https://rss.blog.naver.com/' + id + '.xml', { headers: { 'User-Agent': 'uiwang-alarm' }, signal: AbortSignal.timeout(15000) });   // 멈춘 연결이 5분 실행 전체를 막지 않게
    if (!res.ok) throw new Error('RSS ' + res.status);
    const all = parseRss(await res.text());
    if (!all.length) throw new Error('RSS에서 글을 찾지 못했습니다 (블로그 아이디를 확인해 주세요)');
    const first = !d.blogSeen || (d.blogSeenFor || 'choikisik007') !== id;   // 블로그 아이디를 바꾸면 그 블로그는 처음처럼(알림 없이)
    const pick = pickNew(all.filter(x => first || x.postedAt > d.blogSeen), first, NOW);   // 처음(성공한 적 없음)이면 최신 10개를 알림 없이 — 실패한 실행은 blogSeen을 남기지 않음
    const n = await saveSns(pick);
    await ref.set({ blogLastRun: at, blogLastError: '', blogSeen: newest(pick, first ? '' : d.blogSeen), blogSeenFor: id }, { merge: true });
    await markNew('nbNew', pick);
    if (n) log('블로그 새 글', n + '건');
  } catch (e){ await ref.set({ blogLastRun: at, blogLastError: errText(e) }, { merge: true }); log('블로그 가져오기 실패', errText(e)); }
}
async function facebook(){
  const { ref, d } = await snsCfg();
  if (!d.pageId || !d.token) return;
  if (d.fbLastRun && NOW - Date.parse(d.fbLastRun) < SNS_GAP) return;
  const ver = /^v\d{2}\.0$/.test(d.ver || '') ? d.ver : FB_VER;
  const at = new Date().toISOString();
  try {
    const res = await fetch(`https://graph.facebook.com/${ver}/${encodeURIComponent(d.pageId)}/posts?fields=id,message,permalink_url,created_time,full_picture&limit=5&access_token=${encodeURIComponent(d.token)}`, { signal: AbortSignal.timeout(15000) });
    const json = await res.json();
    if (!res.ok || json.error) throw new Error((json.error && json.error.message) || String(res.status));
    const got = (json.data || []).map(fbPost).filter(Boolean);
    if ((json.data || []).length && !got.length) throw new Error('페이스북 글 형식을 읽지 못했습니다 (주소·날짜를 찾지 못함)');
    const firstFb = !d.fbSeen || (d.fbSeenFor || '') !== String(d.pageId);   // 페이지를 바꾸면 그 페이지는 처음처럼(알림 없이)
    const items = got.filter(x => firstFb || x.postedAt > d.fbSeen);
    const pick = pickNew(items, firstFb, NOW);   // 성공한 적 없으면(토큰 만료 뒤 고친 경우 포함) 알림 없이
    const n = await saveSns(pick);
    await ref.set({ fbLastRun: at, lastRun: at, lastError: '', fbSeen: newest(pick, firstFb ? '' : d.fbSeen) || at, fbSeenFor: String(d.pageId) }, { merge: true });
    await markNew('fbNew', pick);   // 글이 없는 페이지도 ‘한 번 성공’으로 표시
    if (n) log('페이스북 새 글', n + '건');
  } catch (e){ const msg = redact(String((e && e.message) || e), d.token).slice(0, 300);   // 오류 글에 토큰이 섞여도 가림
    await ref.set({ fbLastRun: at, lastRun: at, lastError: msg }, { merge: true }); log('페이스북 가져오기 실패', msg); }
}
/* 예전 페이스북 글(fbposts)을 한 번만 snsposts로 복사 (원본은 둠, 알림은 다시 안 감) */
async function snsMove(){
  const { ref, d } = await snsCfg();
  if (d.snsMoved) return;
  const snap = await db.collection('fbposts').get(); let moved = 0;
  for (const doc of snap.docs){
    const p = doc.data(), url = safeSnsUrl(p.url), postedAt = isoOf(p.postedAt) || isoOf(p.createdAt);
    if (!url || !postedAt) continue;
    try { moved++; await db.doc('snsposts/' + doc.id).create({ src: 'fb', url, title: Array.from(String(p.text || '')).slice(0, 120).join('') || '페이스북에 새 글이 올라왔습니다', thumb: '', postedAt, notified: true, createdAt: p.createdAt || new Date().toISOString() }); }
    catch (e){ if (e.code !== 6) throw e; }
  }
  await ref.set({ snsMoved: true }, { merge: true });
  if (moved) log('예전 페이스북 글 옮김', moved + '건', '(건너뜀 ' + (snap.size - moved) + '건)');
}
/* 새 글 알림: 출처별로 묶어 한 번 */
async function snsNotify(){
  const snap = await db.collection('snsposts').where('notified', '==', false).limit(20).get();
  if (snap.empty) return;
  const by = { blog: [], fb: [] };
  snap.docs.forEach(d => { const p = d.data(); (p.src === 'fb' ? by.fb : by.blog).push({ ref: d.ref, at: -(Date.parse(p.postedAt) || 0),   // 묶음 제목은 가장 새 글
      title: p.title || '새 글', sub: '공유해서 더 많은 시민께 알려 주세요' }); });
  for (const [src, label] of [['blog', '위원장님 블로그 새 글'], ['fb', '위원장님 페이스북 새 글']]){
    const items = by[src]; if (!items.length) continue;
    const p = bundlePush(label, items);
    await sendAll(p.title, p.body, 'roadmap', 'sns-' + src);   // 회원 전체: ‘전체’ 주제로 한 번
    const b = db.batch(); items.forEach(x => b.update(x.ref, { notified: true })); await b.commit();
    log(label + ' 알림', items.length + '건', '전체 주제');
  }
}

/* 5) 비밀번호 초기화 */
async function resets(){
  const snap = await db.collection('resetRequests').where('done', '==', false).get();
  if (snap.empty) return;
  const r = await roles();
  const admins = new Set([r.owner, ...r.admins, ...r.reviewers]);
  for (const d of snap.docs){
    const q = d.data();
    if (!admins.has(q.by) || !q.uid){ await d.ref.update({ done: true, error: '관리자 요청이 아닙니다' }); continue; }
    // 관리자 계정(최고·공동 관리자·검토자)의 비밀번호는 최고 관리자만 초기화할 수 있음 (공동 관리자가 최고 관리자 계정을 가져가지 못하게)
    if (admins.has(q.uid) && q.by !== r.owner){ await d.ref.update({ done: true, error: '관리자 계정의 비밀번호는 최고 관리자만 초기화할 수 있습니다' }); log('비밀번호 초기화 거절(관리자 계정)', q.name); continue; }
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let temp = ''; for (let i = 0; i < 8; i++) temp += chars[crypto.randomInt(chars.length)];
    try { await admin.auth().updateUser(q.uid, { password: temp }); await d.ref.update({ done: true, temp, doneAt: new Date().toISOString() }); log('비밀번호 초기화', q.name); }
    catch (e){ await d.ref.update({ done: true, error: '회원 계정을 찾지 못했습니다' }); }
  }
}

(async () => {
  for (const [name, fn] of [['주제 가입', topicSync], ['공지·일정', boardJob], ['유세', rallies], ['가입', applicants], ['SNS 옮기기', snsMove], ['블로그', blog], ['페이스북', facebook], ['SNS 알림', snsNotify], ['비밀번호', resets], ['승인 알림', welcomes], ['추천 의견', referralsJob], ['시민 옮기기', supMigrateJob], ['숫자 세기', statsJob], ['주제 탈퇴', topicOut], ['비밀번호 찾기', pwHelpJob]]){
    try { await fn(); } catch (e){ console.error(name + ' 처리 중 오류:', e.message); process.exitCode = 1; }
  }
})();
