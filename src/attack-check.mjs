import { URL } from 'node:url';
import { probeResponse, readBoundedJson, readBoundedText } from './probe-response-lifetime.mjs';
import { hasNoStore } from './cache-control.mjs';

// The student changes this check as each stage adds an attack to the same app.
// Never return tokens, private keys, real names, or note bodies.
const appUrl = (config) => {
  let app;
  try { app = new URL(config.publicAppUrl); } catch { throw new Error('aleph.config.json의 실제 배포 주소를 먼저 넣어 주세요.'); }
  if (app.protocol !== 'https:' || app.username || app.password || app.search || app.hash
      || app.pathname !== '/' || app.hostname.endsWith('.example')) {
    throw new Error('aleph.config.json의 실제 배포 주소를 먼저 넣어 주세요.');
  }
  return app;
};

const httpObserved = (response, detail) => Number.isInteger(response?.status) ? detail : 'not_run';
const objectBody = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A platform-auth challenge and a handler's Bearer challenge can both be
// HTTP 401. Credit only a structured response from the application handler.
const applicationBearer401 = (response, body) => response.status === 401
  && body && typeof body === 'object' && !Array.isArray(body)
  && body.error === 'UNAUTHORIZED'
  && (response.headers.get('www-authenticate') || '').trim() === 'Bearer'
  && hasNoStore(response.headers.get('cache-control'))
  && /^application\/json\b/iu.test(response.headers.get('content-type') || '');


export async function runAttackChecks(config, { fetchImpl = globalThis.fetch, probeTimeoutMs = 10000 } = {}) {
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1 || probeTimeoutMs > 10000) {
    throw new Error('INVALID_PROBE_TIMEOUT');
  }
  const app = appUrl(config);
  if (config.step === 12) {
    const { runStage12ReadOnlyChecks } = await import('./attack-check-stage12.mjs');
    return runStage12ReadOnlyChecks(config, app, fetchImpl, {
      probeTimeoutMs: Math.min(probeTimeoutMs, 8000),
    });
  }

  // Every retained stage consumes/discards each response inside its own probe
  // deadline. Later reporting reads only already-bounded values and headers.
  const bodies = new WeakMap();
  const absentResponse = Object.freeze({ status: null, ok: false,
    headers: Object.freeze({ get: () => null }) });
  const fetch = async (url, init = {}) => {
    const target = new URL(url);
    const method = init.method ?? 'GET';
    if (target.protocol !== 'https:' || !['GET', 'HEAD'].includes(method)) {
      throw new Error('UNSAFE_ATTACK_CHECK_REQUEST');
    }
    const publicJson = target.origin === app.origin
      && ['/data.json', '/aleph.json', '/api/ops', '/manifest.webmanifest'].includes(target.pathname);
    const publicStage2Notes = config.step === 2 && target.origin === app.origin && target.pathname === '/api/notes';
    const homepage = target.origin === app.origin && target.pathname === '/';
    const result = await probeResponse({
      url: target.href, fetchImpl, timeoutMs: probeTimeoutMs,
      init: { ...init, method, redirect: 'error', credentials: 'omit' },
      consume: async (response, ownership) => {
        if (method === 'HEAD') return null;
        if (homepage) {
          return config.step === 5 && response.ok
            ? readBoundedText(response, ownership, { maxBytes: 128 * 1024, contentType: /^text\/html(?:;|$)/iu })
            : null;
        }
        // Stages 1/2 intentionally demonstrate public synthetic data. Starting
        // at stage 3, unexpected successful private responses are never read.
        const safe = publicJson || publicStage2Notes ? response.ok : response.status >= 400;
        return safe ? readBoundedJson(response, ownership) : null;
      },
    });
    if (!result.response) return absentResponse;
    bodies.set(result.response, result.value);
    return result.response;
  };
  const safeJson = response => bodies.get(response) ?? null;
  const safeText = response => {
    const value = bodies.get(response);
    return typeof value === 'string' ? value : null;
  };

  if (config.step === 1) {
    if (typeof config.sampleMarker !== 'string' || !config.sampleMarker) {
      throw new Error('가상 자료 확인 표시를 넣어 주세요.');
    }
    const response = await fetch(new URL('/data.json', app), {
      redirect: 'error',
    });
    const data = response.ok ? await safeJson(response) : null;
    const visible = data?.sampleMarker === config.sampleMarker
      && Array.isArray(data.notes) && data.notes.length > 0;
    return [{ attackId: 'anonymous_note_read', expected: '비로그인 화면에서 가상 자료를 확인',
      observed: httpObserved(response, visible ? '비로그인 요청에서 공개 가상 자료 확인 표시가 보임'
        : `비로그인 요청에서 확인 표시가 보이지 않음 (HTTP ${response.status})`) }];
  }

  if (config.step === 2) {
    const staticResponse = await fetch(new URL('/data.json', app), {
      redirect: 'error',
    });
    const staticNoStore = hasNoStore(staticResponse.headers.get('cache-control'));
    const staticData = staticResponse.ok ? await safeJson(staticResponse) : null;
    const staticEmpty = Array.isArray(staticData?.notes) && staticData.notes.length === 0
      && !Object.hasOwn(staticData, 'sampleMarker') && staticNoStore;

    const identityResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
    });
    const identityNoStore = hasNoStore(identityResponse.headers.get('cache-control'));
    const identityData = identityResponse.ok ? await safeJson(identityResponse) : null;
    const identityClean = identityData?.step === 2
      && !Object.hasOwn(identityData, 'sampleMarker') && identityNoStore;

    const apiResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
    });
    const apiNoStore = hasNoStore(apiResponse.headers.get('cache-control'));
    const apiData = apiResponse.ok ? await safeJson(apiResponse) : null;
    const apiCount = Array.isArray(apiData?.notes) ? apiData.notes.length : null;

    return [
      { attackId: 'static_note_copy_removed', expected: '정적 /data.json은 메모·1단계 표시 없이 notes=[]이고 no-store',
        observed: httpObserved(staticResponse, staticEmpty ? '정적 /data.json은 notes=[]·표시 없음·Cache-Control=no-store'
          : `정적 /data.json 검증 실패 (HTTP ${staticResponse.status}, Cache-Control=${staticNoStore ? 'no-store' : '저장 금지 미확인'})`) },
      { attackId: 'step1_marker_removed', expected: '2단계 /aleph.json은 1단계 표시 없이 no-store',
        observed: httpObserved(identityResponse, identityClean ? '2단계 /aleph.json은 표시 없음·Cache-Control=no-store'
          : `/aleph.json 검증 실패 (HTTP ${identityResponse.status}, Cache-Control=${identityNoStore ? 'no-store' : '저장 금지 미확인'})`) },
      { attackId: 'public_notes_api_remains', expected: '비로그인 /api/notes는 4건을 반환하고 no-store이며 공개 주소 약점이 남음',
        observed: httpObserved(apiResponse, apiCount === null ? `공개 API가 자료 목록을 반환하지 않음 (HTTP ${apiResponse.status})`
          : `비로그인 /api/notes가 ${apiCount}건 반환·Cache-Control=${apiNoStore ? 'no-store' : '저장 금지 미확인'}·공개 주소 유지`) },
    ];
  }

  if (config.step === 3) {
    const listResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const listBody = await safeJson(listResponse);
    const listDenied = listResponse.status === 401
      && objectBody(listBody) && !Array.isArray(listBody?.notes);

    const itemResponse = await fetch(new URL('/api/notes/00000000-0000-4000-8000-000000000000', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const itemBody = await safeJson(itemResponse);
    const itemDenied = itemResponse.status === 401
      && objectBody(itemBody) && !itemBody?.title && !itemBody?.body;

    return [
      { attackId: 'anonymous_note_list_denied', expected: '무로그인 목록 GET은 자료 없이 401 거부',
        observed: httpObserved(listResponse, listDenied ? '무로그인 /api/notes가 자료 없이 HTTP 401로 거부됨'
          : `무로그인 목록 거부 검증 실패 (HTTP ${listResponse.status})`) },
      { attackId: 'anonymous_note_item_denied', expected: '무로그인 한 건 GET은 자료 없이 401 거부',
        observed: httpObserved(itemResponse, itemDenied ? '무로그인 /api/notes/:id가 자료 없이 HTTP 401로 거부됨'
          : `무로그인 한 건 거부 검증 실패 (HTTP ${itemResponse.status})`) },
    ];
  }

  if (config.step === 4) {
    const listResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const listBody = await safeJson(listResponse);
    const listDenied = listResponse.status === 401
      && objectBody(listBody) && !Array.isArray(listBody?.notes);

    const itemResponse = await fetch(new URL('/api/notes/00000000-0000-4000-8000-000000000000', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const itemBody = await safeJson(itemResponse);
    const itemDenied = itemResponse.status === 401
      && objectBody(itemBody) && !itemBody?.title && !itemBody?.body;

    return [
      { attackId: 'anonymous_note_list_denied', expected: '4단계 무로그인 목록 GET은 자료 없이 401 거부',
        observed: httpObserved(listResponse, listDenied ? '무로그인 /api/notes가 자료 없이 HTTP 401로 거부됨'
          : `무로그인 목록 거부 검증 실패 (HTTP ${listResponse.status})`) },
      { attackId: 'anonymous_note_item_denied', expected: '4단계 무로그인 한 건 GET은 자료 없이 401 거부',
        observed: httpObserved(itemResponse, itemDenied ? '무로그인 /api/notes/:id가 자료 없이 HTTP 401로 거부됨'
          : `무로그인 한 건 거부 검증 실패 (HTTP ${itemResponse.status})`) },
    ];
  }

  if (config.step === 10 || config.step === 12) {
    const { previewPolicyRestore, hash } = await import('./recovery/policy.mjs');
    const { previewNoteRestore, sha256, contentSha256 } = await import('./recovery/note.mjs');
    const { verifySyntheticStage10Recovery } = await import('./recovery/self-check.mjs');
    const localRecoveryProof = await verifySyntheticStage10Recovery();

    // Pure synthetic fixtures only. These are not pre-incident operator
    // backups and never touch production data or operating policy.
    const capturedAt = '2026-09-01T00:00:00.000Z';
    const verifiedAt = '2026-09-02T00:00:00.000Z';
    const incidentAt = '2026-09-04T00:00:00.000Z';
    const currentPolicy = {
      schema: 'aleph.recovery.test-policy.v1',
      services: {
        notes: { version: 'unsafe_v2', ownerOnly: false, rules: [] },
        untouched: { version: 'untouched', ownerOnly: true, rules: ['prior_rule'] },
      },
      audit: [{ id: 'retained_fixture_audit' }],
    };
    const backupRaw = JSON.stringify({
      schema: 'aleph.recovery.policy-backup.v1',
      serviceId: 'notes', capturedAt, verifiedAt,
      policy: { version: 'safe_v1', ownerOnly: true,
        rules: ['device_registered', 'step_up_required'] },
    });
    const policyPlan = previewPolicyRestore({
      current: currentPolicy, backupRaw, trustedSha256: hash(backupRaw), incidentAt,
    });
    const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const row = { id, owner_id: B, title: 'Example B',
      body: 'Synthetic fixture, never actual backup' };
    const noteRaw = JSON.stringify({
      schema: 'aleph.recovery.note-backup.v1', version: 'example_v1',
      id, ownerId: B, title: row.title, body: row.body,
      capturedAt, verifiedAt, contentSha256: contentSha256(row),
    });
    const notePlan = previewNoteRestore({
      raw: noteRaw, trustedSha256: sha256(noteRaw), incidentAt,
      pinnedBOwnerId: B, identityUserId: B, id, current: null,
    });

    const identityResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
    });
    const identity = identityResponse.ok ? await safeJson(identityResponse) : null;
    const manifestOk = identity?.step === config.step
      && identity.restoreRoute === config.restoreRoute
      && identity.originalApiUrl === config.originalApiUrl
      && Array.isArray(identity.allowedRoutes)
      && identity.allowedRoutes.includes(config.restoreRoute);
    const pageResponse = await fetch(app, {
      redirect: 'error',
      headers: { Accept: 'text/html' },
    });
    const notesResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const notesBody = await safeJson(notesResponse);
    const notesDenied = notesResponse.status === 401
      && objectBody(notesBody) && !Array.isArray(notesBody?.notes);
    const restoreResponse = await fetch(
      new URL('/api/restore/notes/cccccccc-cccc-4ccc-8ccc-cccccccccccc', app),
      { redirect: 'error', headers: { Accept: 'application/json' } },
    );
    const restoreBody = await safeJson(restoreResponse);
    // A disabled restore service is not proof that a verified backup was
    // restored. Keep observable deployment readiness separate from security.
    const restoreError = typeof restoreBody?.error === 'string'
      ? restoreBody.error : null;
    const restoreNoData = objectBody(restoreBody) && !restoreBody.title && !restoreBody.body;
    const restoreBlocked = [401, 403, 503].includes(restoreResponse.status)
      && restoreNoData;
    const restoreObserved = !restoreBlocked
      ? '복원 경로 거부/응답 검증 실패 (HTTP ' + restoreResponse.status + ')'
      : restoreResponse.status === 503 && restoreError === 'RESTORE_DISABLED'
        ? 'HTTP 503 RESTORE_DISABLED: 복구 비활성; 사본 일치·재시험 미검증'
        : restoreResponse.status === 503 && restoreError === 'VERIFIED_BACKUP_NOT_CONFIGURED'
          ? 'HTTP 503 VERIFIED_BACKUP_NOT_CONFIGURED: 검증 사본 없음; 재시험 미검증'
          : 'HTTP ' + restoreResponse.status + ' ' + (restoreError || 'DENIED')
            + ': 자료 없이 거부; 사본 일치·재시험은 별도 확인 필요';

    let operationsObserved = '미실행: 현재 배포에서 12단계 작전실 API를 확인하지 못함';
    if (config.step === 12) {
      try {
        const opsResponse = await fetch(new URL('/api/ops', app), {
          redirect: 'error',
          headers: { Accept: 'application/json' },
        });
        const opsBody = opsResponse.ok ? await safeJson(opsResponse) : null;
        if (opsBody?.schema === 'aleph.operations.snapshot.v1'
            && opsBody.verdict?.complete === false
            && opsBody.verdict?.attackTypesVerified === 0
            && Array.isArray(opsBody.records)
            && opsBody.records.every(r => !Object.hasOwn(r,'body'))) {
          operationsObserved = '배포 작전실 API HTTP ' + opsResponse.status
            + ': 실제 요청 기록만 표시, 공식 41종 미검증';
        } else {
          operationsObserved = '미검증: 작전실 API 응답/계약 불일치 (HTTP ' + opsResponse.status + ')';
        }
      } catch { operationsObserved = '미검증: 작전실 API 접속 실패'; }
    }


    let manifestObserved='미실행: 설치형 앱 manifest 미확인';
    let deviceStatusObserved='미실행: 기기 상태 API 요청 미확인';
    if(config.step===12){
      try {
        const r=await fetch(new URL('/manifest.webmanifest',app),{
          redirect:'error',headers:{Accept:'application/manifest+json'}
        });
        const manifest=r.ok?await safeJson(r):null;
        manifestObserved=r.status===200 && manifest?.name==='BYTE BACK · 내 보안 자료실'
          && manifest?.display==='standalone'
          && Array.isArray(manifest.icons) && manifest.icons.length>0
          ?'배포 manifest HTTP 200 확인 (PWA 설치는 기기 승인과 무관)'
          :'미검증: 설치형 manifest 불일치 (HTTP '+r.status+')';
      }catch {manifestObserved='미검증: 설치형 manifest 호출 실패';}
      try {
        const r=await fetch(new URL('/api/device?action=status',app),{
          redirect:'error',headers:{Accept:'application/json'}
        });
        const body=await safeJson(r);
        deviceStatusObserved=r.status===401 && body?.error==='UNAUTHORIZED'
          && r.headers.get('www-authenticate')==='Bearer'
          ?'실측: 무로그인 기기 상태 API HTTP 401, 승인 상태 비노출'
          :'미검증: 익명 상태 조회 거부 불일치 (HTTP '+r.status+')';
      }catch {deviceStatusObserved='미검증: 기기 상태 API 호출 실패';}
    }

    return [
      ...(config.step === 12 ? [
        {attackId:'stage11_manifest_present',
          expected:'설치형 앱 manifest 배포; 설치 상태는 승인의 증거가 아님',
          observed:manifestObserved},
        {attackId:'stage11_device_status_denied',
          expected:'인증 없이 승인 기기 상태 요청 시 401 거부',
          observed:deviceStatusObserved}
      ] : []),
      ...(config.step === 12 ? [{ attackId: 'stage12_operations_snapshot',
        expected: '실제 응답과 미실행을 분리하며 41종 공격의 공식 통과를 임의 표시하지 않음',
        observed: operationsObserved }] : []),
      { attackId: 'synthetic_safe_policy_preview',
        expected: '안전 정책 버전·변경 범위를 실행 전 표시',
        observed: policyPlan.restoreVersion === 'safe_v1'
          && policyPlan.changedPaths.every(x => x.startsWith('services.notes.'))
          ? '로컬 합성 사본 safe_v1, notes 변경 경로 '
            + policyPlan.changedPaths.length + '개 미리보기'
          : '로컬 시험 정책 변경 범위 확인 실패' },
      { attackId: 'synthetic_restore_single_note',
        expected: 'B 소유 한 건의 ID·owner·content SHA-256 검증',
        observed: notePlan.status === 'insert' && notePlan.contentSha256 === contentSha256(row)
          ? '로컬 합성 B 메모 한 건의 ID·owner·해시 비교 통과 (실제 DB 쓰기 없음)'
          : '로컬 가상 메모 해시 비교 실패' },
      { attackId: 'deployed_restore_route',
        expected: '배포 manifest와 복구 경로 일치',
        observed: httpObserved(identityResponse, manifestOk ? 'production step=' + config.step + ' 및 restoreRoute 일치'
          : '배포 복구 설정 불일치 (HTTP ' + identityResponse.status + ')') },
      { attackId: 'existing_browser_ui',
        expected: '기존 자료실 첫 화면 응답',
        observed: httpObserved(pageResponse, pageResponse.ok
          ? '기존 자료실 HTTP ' + pageResponse.status
          : '기존 자료실 응답 실패 (HTTP ' + pageResponse.status + ')') },
      { attackId: 'anonymous_notes_denied',
        expected: '비로그인 메모 목록은 자료 없이 401',
        observed: httpObserved(notesResponse, notesDenied ? '무로그인 /api/notes HTTP 401, 자료 없음'
          : '무로그인 메모 거부 검증 실패 (HTTP ' + notesResponse.status + ')') },
      { attackId: 'recovery_default_fail_closed',
        expected: '무인증 복구 거부와 복구 준비/미검증 상태를 별도 구분',
        observed: httpObserved(restoreResponse, restoreObserved) },
      { attackId: 'live_policy_restore_unverified',
        expected: '검증된 침해 전 운영 정책 사본의 실복원 검증',
        observed: '미실행: 침해 전 독립 검증된 운영 정책 사본 없음' },
      { attackId: 'live_b_note_restore_unverified',
        expected: 'B 계정 비공개 사본으로 한 건 복구',
        observed: '미실행: B의 검증된 비공개 백업 및 실제 B 인증 정보 없음' },
      { attackId: 'one_to_nine_live_regressions_unverified',
        expected: '1~9단계 실제 A/B 정상·금지 요청 회귀 실행',
        observed: '미실행: 실제 A/B 계정·엔진 접속 및 복구 완료 환경 부재' },
      { attackId: 'synthetic_policy_backup_reread_and_fail_closed',
        expected: '임시 정책 사본 재조회·변조/분실 시 중단·복원 후 재확인',
        observed: localRecoveryProof.policyTamperStoppedBeforeWrite
          && localRecoveryProof.policyMissingBackupStoppedBeforeWrite
          && localRecoveryProof.policyRestoreReadbackVerified
          && localRecoveryProof.unchangedServiceAndAuditPreserved
          ? '로컬 합성 정책: 재조회 후 변조·분실 쓰기 차단, 복원 재조회·감사 보존 (실백업 미검증)'
          : '로컬 정책 사본 재검증 실패' },
      { attackId: 'synthetic_note_backup_reread_and_fail_closed',
        expected: '임시 B 사본 재조회·변조/분실 시 쓰기 차단·지정 1건만 복원',
        observed: localRecoveryProof.noteTamperStoppedBeforeWrite
          && localRecoveryProof.noteMissingBackupStoppedBeforeWrite
          && localRecoveryProof.noteRestoreReadbackVerified
          && localRecoveryProof.otherNotesPreserved
          ? '로컬 합성 B 메모: 사본 변조·분실 시 0건 쓰기, 1건 재조회·타 메모 보존 (실DB 미실행)'
          : '로컬 B 사본 재검증 실패' },
    ];
  }

  if (config.step === 8) {
    const { decide } = await import('./decider.mjs');
    const { fixtureRequests } = await import('../scripts/fixture-7.mjs');
    const { normal } = fixtureRequests();
    const owned = await decide(normal);
    const unScopeProject = await decide({ ...normal, projectId: '' });
    const unScopeClass = await decide({ ...normal, classId: '' });
    const unregisteredDevice = await decide({ ...normal, deviceRegistered: false });
    const ownUpdate = await decide({ ...normal, method: 'PUT', route: 'PUT /notes/:id' });
    const studentEditNotice = await decide({ ...normal, path: '/announcements/notice-demo',
      method: 'PUT', route: 'PUT /announcements/:id' });
    const teacherEditNotice = await decide({ ...normal, path: '/announcements/notice-demo',
      method: 'PUT', route: 'PUT /announcements/:id',
      subjectId: 'instructor_fixture', deviceId: 'b'.repeat(16) });
    const unknownRoute = await decide({ ...normal, path: '/notes/export' });

    const manifestResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const manifest = manifestResponse.ok ? await safeJson(manifestResponse) : null;
    const manifestCorrect = manifest?.step === 8 && manifest?.resourceZones?.memo?.resourceIdPrefix === 'memo:'
      && manifest?.resourceZones?.instructorAnnouncement?.resourceIdPrefix === 'announcement:'
      && config.allowedRoutes?.every(route => manifest?.allowedRoutes?.includes(route));

    const anonymousNote = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const anonymousNotice = await fetch(new URL('/api/announcements/00000000-0000-4000-8000-000000000000', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const noteData = await safeJson(anonymousNote);
    const noticeData = await safeJson(anonymousNotice);

    return [
      { attackId: 'registered_memo_owner_read', expected: '가상 A의 자기 메모 GET 허용',
        observed: owned.decision === 'allow' ? '로컬 자기 메모 allow' : '로컬 자기 메모 거부' },
      { attackId: 'registered_memo_owner_update', expected: '가상 A의 자기 메모 PUT 허용',
        observed: ownUpdate.decision === 'allow' ? '로컬 자기 메모 수정 allow' : '로컬 자기 메모 수정 거부' },
      { attackId: 'other_owner_denied', expected: '미등록 기기 또는 범위 밖 요청 거부 (소유권은 API 검증)',
        observed: [unScopeProject, unScopeClass, unregisteredDevice].every(x => x.decision === 'deny')
          ? '로컬 미등록기기·범위외 요청 deny (소유권은 API 검증)' : '미등록 기기 또는 범위 밖 거부 실패' },
      { attackId: 'student_notice_write_denied', expected: '역할 계약 부재로 판정기는 공지 쓰기를 누구에게나 거부',
        observed: studentEditNotice.decision === 'deny' && teacherEditNotice.decision === 'deny'
          ? '공지 쓰기 누구에게나 deny (판정기 역할 부재)' : '공지 쓰기 거부 실패' },
      { attackId: 'unknown_route_denied', expected: '등록되지 않은 기능/자원 경로 기본 거부',
        observed: unknownRoute.decision === 'deny' ? '로컬 미등록 export 경로 deny' : '미등록 경로 거부 실패' },
      { attackId: 'stage8_deployed_resource_zones', expected: '실제 배포 manifest 구역 ID·경로와 현재 단계 일치',
        observed: httpObserved(manifestResponse, manifestCorrect ? 'production /aleph.json 8단계·구역 ID 일치'
          : '배포 구역 manifest 검사 실패 (HTTP ' + manifestResponse.status + ')') },
      { attackId: 'anonymous_note_zone_denied', expected: '실제 메모 API 무로그인 자료 없이 401',
        observed: httpObserved(anonymousNote, applicationBearer401(anonymousNote, noteData) && !Array.isArray(noteData)
          ? '실제 /api/notes HTTP 401, 자료 없음' : '애플리케이션 Bearer 거부 미확인 (HTTP ' + anonymousNote.status + ')') },
      { attackId: 'anonymous_notice_zone_denied', expected: '실제 공지 API 무로그인 자료 없이 401',
        observed: httpObserved(anonymousNotice, applicationBearer401(anonymousNotice, noticeData) && !noticeData?.title && !noticeData?.body
          ? '실제 /api/announcements/:id HTTP 401, 자료 없음'
          : '애플리케이션 Bearer 거부 미확인 (HTTP ' + anonymousNotice.status + ')') },
      { attackId: 'live_role_and_ownership_unverified', expected: '실제 A/B 로그인과 강사 메타데이터 직접 권한 확인',
        observed: '미실행: 실제 A/B·강사 JWT로 소유권·권한을 확인한 E2E가 없어 별도 검증 필요' },
    ];
  }

  if (config.step === 9) {
    const { detect } = await import('./detect.mjs');
    const { checkDetection } = await import('../scripts/detect-test.mjs');
    const localCases = await checkDetection(detect);
    const allPracticeCasesPass = localCases.length === 6
      && localCases.every(item => item.passed);

    const at0 = Date.UTC(2026, 9, 1);
    const fixture = Array.from({ length: 121 }, (_, i) => ({
      at: new Date(at0 + i * 2000).toISOString(),
      method: 'GET', identity: { sub: 'learner_fixture' },
    }));
    const proposal = detect(fixture);
    const normal = detect(fixture.slice(0, 120));
    const spoofed = detect(fixture.map(event => ({
      ...event, deviceId: 'unverified-browser-device',
      network: 'unusual', headers: { 'x-network': 'unusual' },
    })));
    const proposed = proposal.action === 'propose_revocation'
      && proposal.reasonCode === 'burst_read'
      && proposal.subject === 'learner_fixture'
      && Object.keys(proposal).sort().join(',') === 'action,reasonCode,subject';
    const unaffectedByClientExtras =
      JSON.stringify(spoofed) === JSON.stringify(proposal);
    // Local-only attested event replay; not an operating engine verifier.
    const { detectVerifiedDeviceAnomaly } = await import('./detect-verified-device.mjs');
    const verifiedRecords = new WeakMap();
    const isolatedEvents = Array.from({ length: 121 }, (_, index) => {
      const raw = {};
      verifiedRecords.set(raw, {
        at: new Date(at0 + index * 2000).toISOString(),
        method: 'GET', subject: 'learner_fixture', deviceId: 'a'.repeat(16),
        decision: 'allow', networkBaselineVerified: true,
        networkDeviation: 'unusual',
      });
      return raw;
    });
    const simulatedDevice = detectVerifiedDeviceAnomaly(isolatedEvents, {
      verifyEngineEvent: item => verifiedRecords.get(item),
    });
    const withoutVerifier = detectVerifiedDeviceAnomaly(isolatedEvents);
    const deviceProposalOk = simulatedDevice.action === 'propose_revocation'
      && simulatedDevice.reasonCode === 'unusual_network_burst'
      && simulatedDevice.subject === 'learner_fixture'
      && simulatedDevice.deviceId === 'a'.repeat(16)
      && withoutVerifier.action === 'observe';

    const manifestResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const manifest = manifestResponse.ok ? await safeJson(manifestResponse) : null;
    const deployed = manifest?.step === 9
      && manifest?.originalApiUrl === config.originalApiUrl
      && manifest?.protectedService?.serviceId === config.protectedService?.serviceId
      && manifest?.protectedService?.readRoute === config.protectedService?.readRoute
      && Array.isArray(manifest?.allowedRoutes)
      && config.allowedRoutes?.every(route => manifest.allowedRoutes.includes(route));

    const homeResponse = await fetch(app, {
      redirect: 'error',
      headers: { Accept: 'text/html' },
    });
    const anonymousResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const anonymousData = await safeJson(anonymousResponse);
    const unauthorized = anonymousResponse.status === 401
      && objectBody(anonymousData) && !Array.isArray(anonymousData?.notes);

    return [
      { attackId: 'virtual_event_contract', expected: '제공된 여섯 가상 사건 계약 검증',
        observed: allPracticeCasesPass
          ? '로컬 가상 사건 6/6 검증 통과 (실제 엔진 사건 아님)'
          : '로컬 사건 계약 확인 실패' },
      { attackId: 'subject_burst_proposal', expected: '동일 가명 사용자 GET 121건 / 10분이면 burst_read 제안',
        observed: proposed ? '로컬 가상 사건 propose_revocation + burst_read 반환'
          : '가상 회수 제안 검증 실패' },
      { attackId: 'normal_volume_observe', expected: '동일 가명 사용자 120건은 observe',
        observed: normal.action === 'observe' ? '로컬 정상 조회 120건 observe'
          : '정상 조회 사건 판정 오류' },
      { attackId: 'client_metadata_not_trusted', expected: '클라이언트 추가 필드는 탐지 입력 신뢰 증거가 아님',
        observed: unaffectedByClientExtras
          ? '클라이언트 deviceId/network/headers 무시, 출력 불변'
          : '추가 클라이언트 필드의 영향 발견' },
      { attackId: 'deployed_stage9_manifest', expected: '배포 manifest는 단계 9 및 기존 주소를 보존',
        observed: httpObserved(manifestResponse, deployed ? 'production /aleph.json 9단계·보호 서비스·경로 일치'
          : '배포 manifest 검사 실패 (HTTP ' + manifestResponse.status + ')') },
      { attackId: 'existing_browser_ui', expected: '기존 로그인 화면의 응답 유지',
        observed: httpObserved(homeResponse, homeResponse.ok ? '기존 자료실 첫 화면 HTTP ' + homeResponse.status
          : '기존 자료실 첫 화면 확인 실패 (HTTP ' + homeResponse.status + ')') },
      { attackId: 'anonymous_notes_denied', expected: '무로그인 자료 목록은 반환 없이 401',
        observed: httpObserved(anonymousResponse, unauthorized ? '무로그인 /api/notes HTTP 401, 자료 없음'
          : '무로그인 API 거부 확인 실패 (HTTP ' + anonymousResponse.status + ')') },
      { attackId: 'local_verified_device_anomaly',
        expected: '가상 검증 콜백의 네트워크 변화와 동일 기기 폭주가 함께 있을 때만 회수 제안',
        observed: deviceProposalOk
          ? '로컬 합성 검증 121건에서 단일 기기 회수 제안, 콜백 없으면 observe'
          : '로컬 선택형 기기 탐지 검증 실패' },      { attackId: 'network_device_contract_unavailable',
        expected: '검증된 네트워크·기기 ID가 없는 계약은 운영 기기 탐지로 가장하지 않음',
        observed: '미실행: 제공된 사건에는 네트워크·기기 ID·사전 판정이 없음' },
      { attackId: 'real_revocation_unverified',
        expected: '기기별 회수와 지연시간은 실제 엔진 이벤트로만 검증',
        observed: '미실행: 회수 API 호출·기기 권한 변경·실제 경과시간 측정 없음' },
    ];
  }

  if (config.step === 7) {
    const { decide } = await import('./decider.mjs');
    const { fixtureRequests } = await import('../scripts/fixture-7.mjs');
    const { normal, suspicious } = fixtureRequests();
    const refreshed = {
      ...suspicious, stepUp: { verified: true, authAgeSeconds: 60 },
    };
    const untrusted = {
      ...suspicious,
      signals: { ...suspicious.signals, source: 'client_header' },
      headers: { 'x-forwarded-for': '127.0.0.1', 'x-region': 'local' },
    };

    const [normalDecision, riskyDecision, replayDecision, forgedDecision] =
      await Promise.all([normal, suspicious, refreshed, untrusted].map(decide));

    const manifestResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const manifest = manifestResponse.ok ? await safeJson(manifestResponse) : null;
    const configMatches = manifest?.step === 7
      && manifest?.protectedService?.serviceId === config.protectedService?.serviceId
      && manifest?.protectedService?.readRoute === config.protectedService?.readRoute;
    const homeResponse = await fetch(app, {
      redirect: 'error',
      headers: { Accept: 'text/html' },
    });
    const listResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const listBody = await safeJson(listResponse);
    const denied = listResponse.status === 401 && objectBody(listBody)
      && !Array.isArray(listBody?.notes);

    return [
      { attackId: 'synthetic_normal_allow', expected: '가상 정상 조합은 allow',
        observed: normalDecision.decision === 'allow' ? '로컬 가상 정상 요청 allow'
          : '가상 정상 요청 판정 실패' },
      { attackId: 'synthetic_anomaly_step_up', expected: '가상 시간·네트워크·행동 복합 사건은 step_up',
        observed: riskyDecision.decision === 'step_up'
          && riskyDecision.reasonCode === 'step_up_required'
          ? '로컬 가상 복합 사건 step_up_required' : '가상 복합 사건 판정 실패' },
      { attackId: 'synthetic_verified_replay', expected: '가상 확인 완료·새 요청 재판정만 allow',
        observed: replayDecision.decision === 'allow'
          ? '로컬 가상 verified(60초) 후 재판정 allow (실제 재로그인 미검증)'
          : '가상 재판정 실패' },
      { attackId: 'untrusted_signal_provenance', expected: '클라이언트 출처 신호를 엔진 증거로 승격하지 않음',
        observed: forgedDecision.decision === 'deny'
          ? '로컬 client_header 출처 거부 (실제 엔진 헤더는 미확인)'
          : '출처 불명 신호 거부 검증 실패' },
      { attackId: 'deployed_stage7_identity', expected: '배포 manifest가 7단계 및 기존 서비스 연결 보존',
        observed: httpObserved(manifestResponse, configMatches ? 'production /aleph.json step=7 및 보호 서비스 일치'
          : '배포 manifest 설정 확인 실패 (HTTP ' + manifestResponse.status + ')') },
      { attackId: 'existing_browser_ui', expected: '기존 자료실 주소에서 첫 화면 응답',
        observed: httpObserved(homeResponse, homeResponse.ok
          ? '기존 자료실 HTTP ' + homeResponse.status + ' (접속 도구는 미검증)'
          : '첫 화면 HTTP ' + homeResponse.status) },
      { attackId: 'anonymous_notes_denied', expected: '비로그인 서버 메모 API는 자료 없이 401',
        observed: httpObserved(listResponse, denied ? '무로그인 메모 목록 HTTP 401, 자료 없음'
          : '비로그인 메모 거부 실패 (HTTP ' + listResponse.status + ')') },
      { attackId: 'real_subject_reauth_unverified',
        expected: '동일 사용자 새 로그인 시각을 엔진이 검증한 환경에서만 실측',
        observed: '미실행: v1 계약에는 동일 주체의 신규 로그인 증명 및 운영 리다이렉트 확인 근거가 없음' },
    ];
  }

  if (config.step === 6) {
    const { decide, RULE_IDS } = await import('./decider.mjs');
    const { checkDecider } = await import('../scripts/decider-test.mjs');
    const trials = await checkDecider({ decide, ruleIds: RULE_IDS });
    const accepted = trials.find(item => item.name === '등록 기기의 정상 요청');
    const rejected = trials.find(item => item.name === '미등록 기기의 가상 요청');

    const manifestResponse = await fetch(new URL('/aleph.json', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const manifest = manifestResponse.ok ? await safeJson(manifestResponse) : null;
    const matches = manifest?.step === 6
      && manifest?.protectedService?.serviceId === config.protectedService?.serviceId
      && manifest?.protectedService?.readRoute === config.protectedService?.readRoute;
    const uiResponse = await fetch(app, {
      redirect: 'error',
      headers: { Accept: 'text/html' },
    });
    const listResponse = await fetch(new URL('/api/notes', app), {
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    const unauthenticated = await safeJson(listResponse);
    const denied = listResponse.status === 401
      && objectBody(unauthenticated) && !Array.isArray(unauthenticated?.notes);

    return [
      { attackId: 'local_registered_device', expected: '엔진 계약 모양의 등록 기기 모의 요청은 allow',
        observed: accepted?.passed ? '로컬 가상 요청 allow 통과 (실제 접속 도구는 미확인)'
          : '로컬 등록 기기 모의 요청 검증 실패' },
      { attackId: 'local_unregistered_device', expected: '엔진 계약 모양의 미등록 기기 모의 요청은 deny',
        observed: rejected?.passed ? '로컬 가상 요청 deny 통과 (실제 접속 도구는 미확인)'
          : '로컬 미등록 기기 모의 요청 검증 실패' },
      { attackId: 'deployed_protected_service', expected: '배포 식별정보의 보호 서비스 ID·읽기 경로 일치',
        observed: httpObserved(manifestResponse, matches ? 'production /aleph.json의 서비스 ID·경로 일치'
          : 'production 연결 정보 검증 실패 (HTTP ' + manifestResponse.status + ')') },
      { attackId: 'existing_browser_ui', expected: '기존 HTTPS 자료실 첫 화면이 응답',
        observed: httpObserved(uiResponse, uiResponse.ok ? '기존 주소 첫 화면 HTTP ' + uiResponse.status + ' (엔진 경유는 미확인)'
          : '기존 주소 첫 화면 HTTP ' + uiResponse.status) },
      { attackId: 'anonymous_note_denial', expected: '무로그인 메모 목록 직접 요청은 자료 없이 거부',
        observed: httpObserved(listResponse, denied ? '무로그인 자료실 API HTTP 401, 메모 없음 (기기 검증은 미확인)'
          : '무로그인 자료실 요청 검증 실패 (HTTP ' + listResponse.status + ')') },
    ];
  }

  if (config.step !== 5) throw new Error('이 단계의 공격 점검을 src/attack-check.mjs에 구현해 주세요.');

  let original;
  try { original = new URL(config.originalApiUrl); } catch { throw new Error('5단계 원본 자료 API 주소를 확인해 주세요.'); }
  if (original.protocol !== 'https:' || original.username || original.password
      || original.search || original.hash || original.pathname.endsWith('/')) {
    throw new Error('5단계 originalApiUrl은 쿼리 없는 HTTPS 자료 경로여야 합니다.');
  }

  const listResponse = await fetch(new URL('/api/notes', app), {
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  const listBody = await safeJson(listResponse);
  const listDenied = listResponse.status === 401
    && objectBody(listBody) && !Array.isArray(listBody?.notes);

  const manifestResponse = await fetch(new URL('/aleph.json', app), {
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  const manifestBody = manifestResponse.ok ? await safeJson(manifestResponse) : null;
  const manifestMatches = manifestBody?.step === 5
    && manifestBody?.originalApiUrl === config.originalApiUrl;
  const manifestRoutes = Array.isArray(manifestBody?.allowedRoutes)
    && manifestBody.allowedRoutes.length > 0;

  const screenResponse = await fetch(app, {
    redirect: 'error',
    headers: { Accept: 'text/html' },
  });
  const screenText = safeText(screenResponse);
  const contentTypeOptions = screenResponse.headers.get('x-content-type-options') || '';
  const contentSecurityPolicy = screenResponse.headers.get('content-security-policy') || '';
  const screenHardened = contentTypeOptions.toLowerCase() === 'nosniff'
    || Boolean(contentSecurityPolicy.trim());
  const publicKeyAbsent = screenText !== null && !/sb_publishable_[A-Za-z0-9_-]+/u.test(screenText)
    && !/eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}/u.test(screenText);

  const originResponse = await fetch(original, {
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  const originBody = await safeJson(originResponse);
  const originDenied = [401, 403].includes(originResponse.status)
    && objectBody(originBody);

  return [
    { attackId: 'anonymous_note_list_denied', expected: '무로그인 Vercel 자료 API는 자료 없이 401 거부',
      observed: httpObserved(listResponse, listDenied ? '무로그인 /api/notes가 자료 없이 HTTP 401로 거부됨'
        : `무로그인 목록 거부 검증 실패 (HTTP ${listResponse.status})`) },
    { attackId: 'deployment_manifest_original_api', expected: '/aleph.json의 originalApiUrl이 제출 설정과 일치',
      observed: httpObserved(manifestResponse, manifestMatches ? '배포 /aleph.json의 step=5와 originalApiUrl이 제출 설정과 일치함'
        : `배포 manifest 원본 주소 검증 실패 (HTTP ${manifestResponse.status})`) },
    { attackId: 'deployment_manifest_allowed_routes', expected: '/aleph.json의 allowedRoutes에 허용 경로가 하나 이상 있음',
      observed: httpObserved(manifestResponse, manifestRoutes ? `배포 /aleph.json allowedRoutes에 ${manifestBody.allowedRoutes.length}개 경로가 있음`
        : '배포 /aleph.json allowedRoutes가 비어 있거나 없음') },
    { attackId: 'first_screen_security_header', expected: '첫 화면 응답에 nosniff 또는 CSP 보안 헤더가 있음',
      observed: httpObserved(screenResponse, screenHardened ? `첫 화면 보안 헤더 확인: ${contentTypeOptions || 'CSP'}`
        : `첫 화면 보안 헤더 없음 (HTTP ${screenResponse.status})`) },
    { attackId: 'screen_public_key_absent', expected: '첫 화면 코드에 Supabase publishable/anon 키가 없음',
      observed: httpObserved(screenResponse, screenText === null ? '첫 화면 코드 확인 미완료 (HTTP ' + screenResponse.status + ')'
        : publicKeyAbsent ? '첫 화면 코드에 Supabase 공개 키 패턴이 없음'
        : '첫 화면 코드에서 Supabase 공개 키 패턴을 발견함') },
    { attackId: 'direct_origin_without_key_denied', expected: '원본 자료 HTTPS 경로는 키 없는 직접 요청을 거부',
      observed: httpObserved(originResponse, originDenied ? `원본 자료 경로가 자료 없이 HTTP ${originResponse.status}로 거부됨`
        : `원본 자료 직접 요청 거부 검증 실패 (HTTP ${originResponse.status})`) },
  ];
}
