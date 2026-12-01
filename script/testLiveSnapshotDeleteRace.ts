/**
 * 지운 방이 저장본에서 되살아나지 않는지 — 실제 서버 + Supabase(live_games) 테스트.
 * 사용자 제보(2026-12-01): 재시작이 아닌데 "서버가 다시 시작되어 마지막 저장 시점(15:37:24)부터 이어집니다"가 떴다
 *   → 방을 지운 뒤 다음 저장 주기(30초) 전에 누가 그 판을 조회·재접속하면 표에 남은 줄로 되살렸다(11/30 메인 9qqlwqr3).
 * 확인: ① 방 저장됨 ② 방장 삭제 직후 다른 소켓이 get_game·rejoin_game → 게임 없음 ③ 표의 줄이 바로 지워짐
 * 서버: LIVE_SNAPSHOT=on LIVE_SNAPSHOT_SERVER_ID=test-local LIVE_SNAPSHOT_FLUSH_MS=3000 SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=…
 * 사용: URL=http://localhost:5297 SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… npx tsx script/testLiveSnapshotDeleteRace.ts
 */
import { io } from 'socket.io-client';

const URL = process.env.URL || 'http://localhost:5297';
const REST = `${String(process.env.SUPABASE_URL).replace(/\/+$/, '')}/rest/v1/live_games`;
const KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let bad = 0;
const check = (ok: boolean, msg: string) => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); };
const rowExists = async (id: string) => ((await (await fetch(`${REST}?game_id=eq.${id}&select=game_id`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } })).json()) as any[]).length > 0;
const connect = () => new Promise<any>(res => { const s = io(URL, { transports: ['websocket'] }); s.on('connect', () => res(s)); });
const call = (s: any, ev: string, p: any) => new Promise<any>(res => { s.emit(ev, p, (r: any) => res(r)); setTimeout(() => res({ error: 'timeout' }), 10000); });

(async () => {
	const host = await connect(), other = await connect();
	const c = await call(host, 'create_game', { playerName: '삭제테스트' });
	const { gameId, playerId } = c;
	host.emit('auto_setup_test', { gameId }); // 판을 진행시켜 저장되게(갓 만든 빈 방은 바뀐 게 없어 저장 안 됨)
	await sleep(6000); // 저장 주기(3초) 한 번 이상
	check(await rowExists(gameId), `① 방이 표에 저장됨 (${gameId})`);

	const d = await call(host, 'delete_game', { gameId, playerId });
	const [g1, g2] = await Promise.all([call(other, 'get_game', { gameId }), call(other, 'rejoin_game', { gameId, playerId })]);
	check(!d?.error, `② 방장 삭제 (${d?.error ?? 'ok'})`);
	check(!g1?.game, `② 삭제 직후 get_game → 게임 없음 (${g1?.error ?? 'game 있음'})`);
	check(!g2?.game, `② 삭제 직후 rejoin_game → 게임 없음 (${g2?.error ?? 'game 있음'})`);
	await sleep(1500);
	check(!(await rowExists(gameId)), '③ 표의 줄이 저장 주기를 기다리지 않고 지워짐');
	await sleep(4000);
	const g3 = await call(other, 'get_game', { gameId });
	check(!g3?.game && !(await rowExists(gameId)), '③ 다음 저장 주기 뒤에도 게임·줄 없음');

	console.log(bad === 0 ? '\n전부 통과' : `\n${bad}건 실패`);
	setTimeout(() => process.exit(bad === 0 ? 0 : 1), 100);
})();
setTimeout(() => { console.log('시간 초과'); process.exit(1); }, 60000);
