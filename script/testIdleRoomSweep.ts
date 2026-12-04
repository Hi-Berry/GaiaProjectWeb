/**
 * 버려진 방 자동 정리 — 실제 서버(+ Supabase live_games) 테스트.
 * 사용자(2026-12-04): "방 만들고 비번 까먹었다고 하니 그 방을 없앨 방법이 없다" → 로비 6시간·진행 중 24시간 무변화 + 좌석 주인 미접속이면 서버가 지운다.
 * 서버(시간 줄여서): ROOM_IDLE_LOBBY_MS=3000 ROOM_IDLE_GAME_MS=8000 ROOM_SWEEP_MS=1000
 *   LIVE_SNAPSHOT=on LIVE_SNAPSHOT_SERVER_ID=test-local LIVE_SNAPSHOT_FLUSH_MS=2000 LIVE_SNAPSHOT_INCLUDE_BOTS=1 SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=…
 * 사용: URL=http://localhost:5297 SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx script/testIdleRoomSweep.ts
 *   PHASE=prep  (서버 ROOM_IDLE_GAME_MS=600000) → 진행 중 판 OLD를 만들고 25초 방치, FRESH를 만든 뒤 곧바로 서버 종료(SIGTERM)
 *   PHASE=after OLD=<id> FRESH=<id> (서버 ROOM_IDLE_GAME_MS=20000으로 재시작) → 종료 신호 때 다시 저장돼 둘 다 saved_at은 몇 초 전.
 *     OLD는 마지막 변화(act)가 20초+ 전이라 되살리지 않고 줄도 지워야 한다(saved_at으로 세면 되살아남 = 배포마다 시계가 0이 되는 버그).
 *     FRESH는 되살아나고, 이후 act부터 세어 지워져야 한다.
 */
import { io } from 'socket.io-client';

const URL = process.env.URL || 'http://localhost:5297';
const REST = `${String(process.env.SUPABASE_URL).replace(/\/+$/, '')}/rest/v1/live_games`;
const KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let bad = 0;
const check = (ok: boolean, msg: string) => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); };
const rowExists = async (id: string) => ((await (await fetch(`${REST}?game_id=eq.${id}&select=game_id`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } })).json()) as any[]).length > 0;
const connect = () => new Promise<any>(res => { const s = io(URL, { transports: ['websocket'], forceNew: true }); s.on('connect', () => res(s)); });
const call = (s: any, ev: string, p: any) => new Promise<any>(res => { s.emit(ev, p, (r: any) => res(r)); setTimeout(() => res({ error: 'timeout' }), 10000); });
const done = () => { console.log(bad === 0 ? '\n전부 통과' : `\n${bad}건 실패`); setTimeout(() => process.exit(bad === 0 ? 0 : 1), 100); };

(async () => {
	const viewer = await connect();
	const exists = async (id: string) => !!(await call(viewer, 'get_game', { gameId: id }))?.game;

	if (process.env.PHASE === 'prep') {
		const mk = async (name: string) => {
			const h = await connect();
			const { gameId } = await call(h, 'create_game', { playerName: name });
			h.emit('auto_setup_test', { gameId });
			await sleep(4000);
			check(await rowExists(gameId), `저장됨 ${gameId}`);
			h.disconnect();
			return gameId as string;
		};
		const old = await mk('오래방치');
		await sleep(25000); // 아무 변화 없이 방치
		const fresh = await mk('방금까지');
		console.log(`OLD=${old} FRESH=${fresh}`);
		return done();
	}
	if (process.env.PHASE === 'after') {
		const OLD = String(process.env.OLD), FRESH = String(process.env.FRESH);
		check(!(await exists(OLD)), 'OLD: 재시작 뒤 조회해도 되살아나지 않음(마지막 변화 20초 넘음 — saved_at은 종료 때 다시 저장돼 몇 초 전)');
		check(await exists(FRESH), 'FRESH: 마지막 변화가 20초 안이면 정상으로 되살아남');
		await sleep(1500);
		check(!(await rowExists(OLD)), 'OLD 저장본 줄도 지워짐');
		await sleep(20000);
		check(!(await exists(FRESH)), 'FRESH: 되살린 뒤에도 마지막 변화 시각부터 세어 20초 넘자 지워짐');
		return done();
	}

	// A. 로비 방, 방장이 끊김 → 3초 넘으면 지워짐
	const a = await connect();
	const A = (await call(a, 'create_game', { playerName: '로비버림' })).gameId;
	a.disconnect();
	await sleep(1200);
	check(await exists(A), 'A 로비 방: 3초 전엔 남아 있음');
	// B. 로비 방, 방장이 접속해 있음 → 시간 지나도 남음
	const b = await connect();
	const B = (await call(b, 'create_game', { playerName: '로비접속중' })).gameId;
	// C. 진행 중 판, 방장 끊김 → 로비 기준(3초)으론 안 지워지고 진행 기준(8초) 넘으면 지워짐 + 저장본 줄 삭제
	const c = await connect();
	const C = (await call(c, 'create_game', { playerName: '진행버림' })).gameId;
	c.emit('auto_setup_test', { gameId: C });
	await sleep(4000); // 저장 주기(2초) 지나 줄 생김, auto_setup 진행 끝
	check(await rowExists(C), 'C 진행 중 판: 저장본 줄 있음');
	c.disconnect();
	await sleep(1500);
	check(!(await exists(A)), 'A 로비 방: 방장 없이 3초 넘자 지워짐');
	check(await exists(B), 'B 로비 방: 방장이 접속해 있으면 남음');
	await sleep(2500);
	check(await exists(C), 'C 진행 중 판: 로비 기준(3초)은 넘었어도 남음');
	await sleep(7000);
	check(!(await exists(C)), 'C 진행 중 판: 마지막 변화 뒤 8초 넘자 지워짐');
	await sleep(500);
	check(!(await rowExists(C)), 'C 저장본 줄도 지워짐(되살아나지 않음)');
	check(await exists(B), 'B 여전히 남음(접속 중)');
	b.disconnect();
	await sleep(4500);
	check(!(await exists(B)), 'B 방장이 나간 뒤 3초 넘자 지워짐');
	done();
})();
setTimeout(() => { console.log('시간 초과'); process.exit(1); }, 90000);
