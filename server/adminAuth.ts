/**
 * [사용자 2026-12-16] 관리자 비밀번호 확인을 한 곳에서 한다. 비번은 두 종류다(사용자 결정: 게임 안 관리자 모드는 고정 비번 — 2026-12-16 '0011'에서 '381412'로 변경).
 *   - 'game'   : 게임 안 관리자 모드(소켓 admin_* 이벤트) — 고정 비번(GAME_ADMIN_CODE). 서버만 알고 브라우저 코드에는 넣지 않는다
 *                (예전에는 클라이언트 AdminModeDialog 에 '0011'이 박혀 있어 개발자 도구로 누구나 볼 수 있었다).
 *   - 'status' : 서버 현황 페이지 방 삭제·'여기서 플레이하세요' 안내 지정(HTTP) — 환경변수 STATUS_ADMIN_TOKEN,
 *                미설정 시 GAME_ADMIN_CODE. 공개 운영 서버에는 꼭 설정할 것.
 *
 * 대입 방지: 틀린 비번은 종류별로 따로 세어 접속 주소당 10분에 5번, 서버 전체 10분에 20번까지만 받는다
 * (그 뒤엔 맞는 비번도 10분간 거절). 종류를 나눠 세므로 게임 쪽에서 틀려도 현황 페이지는 막히지 않는다.
 */
import type { IncomingHttpHeaders } from 'http';

export type AdminKind = 'game' | 'status';

const GAME_ADMIN_CODE = '381412';

function expectedPassword(kind: AdminKind): string {
	if (kind === 'game') return GAME_ADMIN_CODE;
	return process.env.STATUS_ADMIN_TOKEN?.trim() || GAME_ADMIN_CODE;
}

const WINDOW_MS = 10 * 60 * 1000;
const PER_KEY_LIMIT = 5;
const GLOBAL_LIMIT = 20;
const fails: Record<AdminKind, { byKey: Map<string, number[]>; all: number[] }> = {
	game: { byKey: new Map(), all: [] },
	status: { byKey: new Map(), all: [] },
};

/** 프록시(Caddy·Render)가 맨 뒤에 붙인 값이 실제 접속 주소 — 맨 앞은 클라이언트가 지어낼 수 있다. */
export function clientKeyFrom(headers: IncomingHttpHeaders, remoteAddress: string | undefined): string {
	const xff = String(headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
	return xff[xff.length - 1] || remoteAddress || '?';
}

export type AdminCheck = { ok: true } | { ok: false; status: 403 | 429; error: string };

/** 비번을 확인한다. 틀리면 실패 횟수를 센다. key 는 접속 주소(clientKeyFrom). */
export function checkAdminPassword(input: unknown, key: string, kind: AdminKind): AdminCheck {
	const now = Date.now();
	const f = fails[kind];
	f.byKey.forEach((ts, k) => {
		const kept = ts.filter(t => now - t < WINDOW_MS);
		if (kept.length) f.byKey.set(k, kept); else f.byKey.delete(k);
	});
	f.all = f.all.filter(t => now - t < WINDOW_MS);
	const mine = f.byKey.get(key) || [];
	if (mine.length >= PER_KEY_LIMIT || f.all.length >= GLOBAL_LIMIT) {
		return { ok: false, status: 429, error: '비밀번호를 너무 많이 틀렸습니다. 10분 뒤에 다시 시도하세요.' };
	}
	const given = typeof input === 'string' ? input.trim() : '';
	if (given && given === expectedPassword(kind)) return { ok: true };
	mine.push(now);
	f.byKey.set(key, mine);
	f.all.push(now);
	return { ok: false, status: 403, error: '관리자 비밀번호가 틀렸습니다.' };
}
