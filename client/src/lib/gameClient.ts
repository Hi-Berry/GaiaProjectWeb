import { io, Socket } from 'socket.io-client';
import type { GaiaGameState as GameState, PlayerState, StructureType, ResearchTrack } from '@shared/gameConfig';
import {
  GAME_SYNC_PROTOCOL,
  type GameDeltaMessage,
  type GameSyncMessage,
} from '@shared/gameSync';

export type { GameState, PlayerState, StructureType, ResearchTrack };

export type ChatMessage = NonNullable<GameState['chatMessages']>[number];

let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    socket = io({
      path: '/socket.io',
      transports: ['websocket', 'polling'],
    });
  }
  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

export function getStoredPlayerId(gameId: string): string | null {
  return localStorage.getItem(`gaia-${gameId}-playerId`);
}

export function storePlayerId(gameId: string, playerId: string) {
  localStorage.setItem(`gaia-${gameId}-playerId`, playerId);
}

export function getStoredSpectatorId(gameId: string): string | null {
  return localStorage.getItem(`gaia-${gameId}-spectatorId`);
}

export function storeSpectatorId(gameId: string, spectatorId: string) {
  localStorage.setItem(`gaia-${gameId}-spectatorId`, spectatorId);
}

// [낙관적 UI 동기화] 프리액션을 빠르게 연타하면, 서버가 이전 프리액션을 처리하며 보낸 옛 game_updated가
// 뒤늦게 도착해 더 최신인 클라 낙관상태를 덮어써 되돌아가는(rubber-banding) 현상이 있다. 클라가 '이번 턴
// 낙관적으로 보낸 프리액션 수'(_optimisticFreeCount)를 세고, 서버의 freeActionUndoStack.length와 비교해
// 서버가 뒤처진 패킷은 Game.tsx에서 무시한다(곧 따라잡은 패킷이 온다). undo는 감소, 권위패킷 적용 시 동기화.
let _optimisticFreeCount = 0;
let _lastFreeActionAt = 0;
// [러버밴딩 v2] '이미 화면에 적용한 서버 프리액션 수'의 최고치. 연타로 optimisticCount가 서버를 추월(거부 클릭 포함)해도
// UI가 동결되지 않도록, 스킵 기준을 'optimisticCount 미달'이 아니라 '이미 적용한 수보다 후퇴(stale)'로 바꾸기 위함.
let _lastAppliedServerFreeCount = 0;
// [버그수정 2026-09-17 사용자 제보 "0/4/1에서 번 후 Undo Undo 하면 0/2/2에서 멈춤"] 서버는 정상(e2e 3시나리오 통과)이고
// 클라 stale-스킵이 원인: 되돌리기 응답은 카운트가 '내려가는' 정당한 패킷인데, 첫 undo 응답이 noteApplied로 기준선을
// 도로 올려(max) 두 번째 undo 응답(더 낮은 카운트)을 stale로 버렸다(프리액션 3개 이상 + 빠른 연속 undo에서 재현).
// 서버로 보냈지만 아직 응답을 못 받은 undo 수. >0 이면 내려가는 패킷을 스킵하지 않고 기준선을 그 값으로 내린다.
let _pendingUndo = 0;

export const GameClient = {
  listGames(): Promise<{
    games: Array<{
      id: string;
      playerCount: number;
      maxPlayers: number;
      phase: string;
      createdAt: number;
      hostName: string | null;
      players: Array<{ id: string; name: string; isHost: boolean }>;
    }>;
  }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('list_games', (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  createGame(playerName: string, password?: string): Promise<{ gameId: string; playerId: string; game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('create_game', { playerName, password: password || undefined }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  joinGame(gameId: string, playerName: string, password?: string): Promise<{ gameId: string; playerId: string; game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('join_game', { gameId, playerName, password: password || undefined }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** 방 한정 이름/비번으로 좌석 복귀(다른 기기 이어하기) — 참가 시 비번을 걸었던 좌석의 playerId를 받는다 */
  accountRejoin(gameId: string, playerName: string, password: string): Promise<{ gameId: string; playerId: string; playerName: string }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('account_rejoin', { gameId, playerName, password }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** spectatorId: 예전에 이 게임에서 쓰던 관전 ID. 주면 서버가 새로 만들지 않고 재사용한다
   *  (안 주면 다시 관전할 때마다 새 ID가 생겨 채팅 관전자 목록에 같은 이름이 쌓였다 — 2026-08-14). */
  watchGame(gameId: string, name?: string, spectatorId?: string): Promise<{ gameId: string; spectatorId: string; game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('watch_game', { gameId, name, spectatorId }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** [사용자 2026-11-06] 끝난 게임 기록으로 리플레이 관전 방을 연다 → 방 ID (그 방을 숨은 관전으로 보면 된다) */
  replayOpen(gameId: string): Promise<{ roomId: string }> {
    return new Promise((resolve, reject) => {
      getSocket().emit('replay_open', { gameId }, (response: any) => {
        if (!response || response.error) reject(new Error(response?.error ?? '리플레이를 열지 못했습니다'));
        else resolve(response);
      });
    });
  },

  /** 리플레이 방에서 보여줄 수(0 = 시작 전) */
  replaySeek(roomId: string, index: number) {
    getSocket().emit('replay_seek', { roomId, index });
  },

  /** 리플레이 방: from 기준 다음(+1)/이전(-1) 라운드 첫 수로 */
  replaySeekRound(roomId: string, from: number, roundStep: 1 | -1): Promise<number> {
    return new Promise(resolve => {
      getSocket().emit('replay_seek', { roomId, from, roundStep }, (r: { index: number }) => resolve(r?.index ?? from));
    });
  },

  getGame(gameId: string): Promise<{ game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('get_game', { gameId }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** 전체 기준점 + revision을 받아 델타 스트림을 시작하거나 어긋난 상태를 자동 복구한다. */
  syncGame(gameId: string): Promise<{ game: GameState; revision: number; protocol: number }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.timeout(4000).emit('sync_game', { gameId, protocol: GAME_SYNC_PROTOCOL }, (timeoutError: Error | null, response: any) => {
        if (timeoutError) { reject(new Error('Game sync timed out')); return; }
        if (response?.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** 백그라운드 탭 생존 확인용 경량 핑 — 응답 없으면 좀비 소켓, inRoom=false면 방에서 빠진 상태. */
  pingServer(gameId: string, timeoutMs = 8000): Promise<{ ok: true; inRoom: boolean }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.timeout(timeoutMs).emit('client_ping', { gameId }, (timeoutError: Error | null, response: any) => {
        if (timeoutError || !response?.ok) { reject(new Error('ping timed out')); return; }
        resolve(response);
      });
    });
  },

  // 진행 중 게임의 분석용 로그 스냅샷 받기 (최종 저장과 동일 포맷)
  exportGameSnapshot(gameId: string): Promise<{ payload: any }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('export_game_snapshot', { gameId }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  rejoinGame(gameId: string, playerId: string): Promise<{ game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('rejoin_game', { gameId, playerId }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  leaveGame(gameId: string) {
    const s = getSocket();
    s.emit('leave_game', { gameId });
    localStorage.removeItem(`gaia-${gameId}-playerId`);
  },

  /** 방장 전용: 플레이어 슬롯 추가 (한 컴퓨터 4인플용). 반환: { playerId, name, game } */
  hostAddPlayer(gameId: string, playerName?: string): Promise<{ playerId: string; name: string; game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('host_add_player', { gameId, playerName }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** 방장 전용: 시작 전 로비에서 방 삭제. 성공 시 모두 로비로 나가게 됨 */
  deleteGame(gameId: string, playerId?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('delete_game', { gameId, playerId }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  hostAddBot(gameId: string, botName?: string): Promise<{ botId: string; name: string; game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('host_add_bot', { gameId, botName }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
    });
  },

  /** 현재 조작할 플레이어로 전환 (방장은 아무 플레이어나 선택 가능, 한 컴퓨터 교대 플레이용) */
  switchPlayer(gameId: string, playerId: string): Promise<{ game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('rejoin_game', { gameId, playerId }, (response: any) => {
        if (response.error) reject(new Error(response.error));
        else resolve({ game: response.game });
      });
    });
  },

  /** 방장 전용: 로비에서 추가한 플레이어/봇 제거 */
  removePlayer(gameId: string, targetPlayerId: string): Promise<{ game: GameState }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('host_remove_player', { gameId, targetPlayerId }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve({ game: response.game });
      });
    });
  },

  startGame(gameId: string) {
    const s = getSocket();
    s.emit('start_game', { gameId });
  },

  setUseFactionBidding(gameId: string, useFactionBidding: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('set_use_faction_bidding', { gameId, useFactionBidding }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  setFriendlyMatch(gameId: string, friendlyMatch: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('set_friendly_match', { gameId, friendlyMatch }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  setSeparateSpectatorChat(gameId: string, separate: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('set_separate_spectator_chat', { gameId, separate }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  factionBidRaise(gameId: string, newBid: number) {
    const s = getSocket();
    s.emit('faction_bid_raise', { gameId, newBid });
  },

  factionBidPass(gameId: string) {
    const s = getSocket();
    s.emit('faction_bid_pass', { gameId });
  },

  factionBidPick(gameId: string, factionId: string, turnOrder: number) {
    const s = getSocket();
    s.emit('faction_bid_pick', { gameId, factionId, turnOrder });
  },

  autoSetupTest(gameId: string) {
    const s = getSocket();
    s.emit('auto_setup_test', { gameId });
  },

  selectFaction(gameId: string, factionId: string, turnOrder?: number) {
    const s = getSocket();
    s.emit('select_faction', { gameId, factionId, turnOrder });
  },

  confirmFactions(gameId: string) {
    const s = getSocket();
    s.emit('confirm_factions', { gameId });
  },

  placeStartingMine(gameId: string, tileId: string, factionId?: string) {
    const s = getSocket();
    s.emit('place_starting_mine', { gameId, tileId, factionId });
  },

  buildMine(gameId: string, tileId: string, useGaiaformer?: boolean) {
    const s = getSocket();
    s.emit('build_mine', { gameId, tileId, useGaiaformer });
  },

  placeGaiaformer(gameId: string, tileId: string, qicUsed?: number) {
    const s = getSocket();
    s.emit('place_gaiaformer', { gameId, tileId, qicUsed: qicUsed || 0 });
  },

  placeIvitsSpaceStation(gameId: string, tileId: string) {
    const s = getSocket();
    s.emit('place_ivits_space_station', { gameId, tileId });
  },

  placeLostPlanet(gameId: string, tileId: string, qicToSpend: number) {
    const s = getSocket();
    s.emit('place_lost_planet', { gameId, tileId, qicToSpend });
  },

  endTurn(gameId: string) {
    const s = getSocket();
    s.emit('end_turn', { gameId });
  },

  resetTurn(gameId: string) {
    const s = getSocket();
    s.emit('reset_turn', { gameId });
  },

  /** [롤백 투표] 호스트: 특정 로그 seq 지점으로 롤백 요청 (다른 사람 전원 동의 시 실행) */
  requestRollback(gameId: string, seq: number, reason: { code: string; text?: string }): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('request_rollback', { gameId, seq, reason }, (r: any) => {
        if (r?.error) reject(new Error(r.error)); else resolve();
      });
    });
  },

  /** [2026-11-27] 가장 최근 롤백 취소 요청 (아직 아무도 행동하지 않았을 때만 · 다른 사람 전원 동의 시 실행) */
  requestRollbackUndo(gameId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('request_rollback_undo', { gameId }, (r: any) => {
        if (r?.error) reject(new Error(r.error)); else resolve();
      });
    });
  },

  /** [롤백 투표] 요청받은 사람: 동의/거절
   *  [버그 2026-08-17 사용자 제보 "폰에서 롤백창 버튼이 반응 없다"] 예전엔 fire-and-forget이라
   *  서버가 어떤 이유로 거부해도(좌석 매핑 없음 등) 화면에 아무 변화가 없어 원인을 알 수 없었다.
   *  → 콜백으로 사유를 받고, playerId도 함께 보내 소켓 좌석 매핑이 비어도 처리되게 한다.
   *  응답이 아예 안 오는 경우(구버전 서버·죽은 소켓)도 5초 후 실패로 알린다. */
  respondRollback(gameId: string, accept: boolean, playerId?: string | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('서버 응답이 없습니다. 연결을 확인하고 다시 시도해 주세요.'));
      }, 5000);
      s.emit('respond_rollback', { gameId, accept, playerId: playerId ?? undefined }, (r: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (r?.error) reject(new Error(r.error)); else resolve();
      });
    });
  },

  selectIncomeItem(gameId: string, itemId: string) {
    const s = getSocket();
    s.emit('select_income_item', { gameId, itemId });
  },

  selectAllIncomeItems(gameId: string) {
    const s = getSocket();
    s.emit('select_all_income_items', { gameId });
  },

  /** [2026-11-06] 받는 순서에 따라 결과가 갈릴 때 두 결과 중 하나 고르기 → 서버가 그 순서로 받고 완료 */
  chooseIncomeOption(gameId: string, kind: 'now' | 'charge'): Promise<{ ok?: boolean; error?: string }> {
    const s = getSocket();
    return new Promise((resolve) => s.emit('choose_income_option', { gameId, kind }, (r: { ok?: boolean; error?: string }) => resolve(r ?? {})));
  },

  undoIncomeItem(gameId: string) {
    const s = getSocket();
    s.emit('undo_income_item', { gameId });
  },

  finishIncomeSelection(gameId: string) {
    const s = getSocket();
    s.emit('finish_income_selection', { gameId });
  },

  /** [사용자 2026-08-28] 수입 자동 최적 사용 여부를 서버에 전달 — 끄면 기존 수익 선택 팝업.
   *  playerId를 같이 실어 재접속 직후 좌석 매핑이 아직 없어도 처리되게 한다(respondRollback과 같은 패턴). */
  setIncomeAutoPref(gameId: string, enabled: boolean, playerId?: string | null) {
    const s = getSocket();
    s.emit('set_income_auto_pref', { gameId, enabled, playerId: playerId ?? undefined });
  },

  respondPowerOffer(gameId: string, offerId: string, accept: boolean, brainFirst?: boolean, piAddFirst?: boolean) {
    const s = getSocket();
    const payload: { gameId: string; offerId: string; accept: boolean; brainFirst?: boolean; piAddFirst?: boolean } = { gameId, offerId, accept };
    if (brainFirst !== undefined) payload.brainFirst = brainFirst;
    if (piAddFirst !== undefined) payload.piAddFirst = piAddFirst;
    s.emit('respond_power_offer', payload);
  },

  acceptAllPowerOffers(gameId: string) {
    const s = getSocket();
    s.emit('accept_all_power_offers', { gameId });
  },

  toggleTestMode(gameId: string) {
    const s = getSocket();
    s.emit('toggle_test_mode', { gameId });
  },

  debugSetResources(gameId: string, resources: Partial<PlayerState>) {
    const s = getSocket();
    s.emit('debug_set_resources', { gameId, resources });
  },

  /** 관리자 모드 입장 비번 확인 — 비번은 서버만 안다(브라우저 코드에 넣지 않음). */
  adminVerify(adminCode: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_verify', { adminCode }, (response: any) => {
        if (response?.ok) resolve();
        else reject(new Error(response?.error || '비밀번호가 맞지 않습니다.'));
      });
    });
  },

  adminSetPlayerState(gameId: string, targetPlayerId: string, resources: Partial<PlayerState>, adminCode: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_set_player_state', { gameId, targetPlayerId, resources, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  adminForceEndGame(gameId: string, adminCode: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_force_end_game', { gameId, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  /** 타클론: 파워 소비 시 브레인 스톤 우선 사용 전역 토글 */
  setTaklonsBrainPriority(gameId: string, value: boolean) {
    const s = getSocket();
    s.emit('set_taklons_brain_priority', { gameId, value });
  },

  /** GM/Admin: 현재 턴을 특정 플레이어로 강제 지정 (디버그용, 서버 가드 있음) */
  /** 관리자: 좌석 비밀번호 강제 설정(덮어쓰기). 로그인은 '내 좌석 이어하기'에 이름 + 이 비번. */
  adminSetSeatPassword(gameId: string, targetPlayerId: string, password: string, adminCode: string): Promise<{ name: string }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_set_seat_password', { gameId, targetPlayerId, password, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve({ name: response?.name ?? '' });
      });
    });
  },

  /** 본인 좌석 비밀번호 설정(덮어쓰기). 로그인은 '내 좌석 이어하기'에 이름 + 이 비번. */
  setMySeatPassword(gameId: string, playerId: string, password: string): Promise<{ name: string }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('set_my_seat_password', { gameId, playerId, password }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve({ name: response?.name ?? '' });
      });
    });
  },

  adminSetCurrentTurn(gameId: string, targetPlayerId: string, adminCode: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_set_current_turn', { gameId, targetPlayerId, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve();
      });
    });
  },

  adminRollbackTurn(gameId: string, adminCode: string, targetPlayerId?: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_rollback_turn', { gameId, adminCode, targetPlayerId }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve(response?.playerName);
      });
    });
  },

  /** [2026-09-30] GM/Admin: 사람별 롤백 잔여 횟수 설정 */
  adminSetRollbackRemaining(gameId: string, targetPlayerId: string, remaining: number, adminCode: string): Promise<{ remaining: number; limit: number }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_set_rollback_remaining', { gameId, targetPlayerId, remaining, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve({ remaining: response?.remaining ?? remaining, limit: response?.limit ?? 0 });
      });
    });
  },

  /** GM/Admin: 관전자 강퇴 — 방에서 내보내고 같은 브라우저로는 다시 관전 못 하게 막는다 */
  adminKickSpectator(gameId: string, spectatorId: string, adminCode: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_kick_spectator', { gameId, spectatorId, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve(response?.name ?? '관전자');
      });
    });
  },

  /** GM/Admin: 연방 토큰의 초록/빨강 상태 토글 (이미 뒤집힌 연방을 다시 초록으로 되돌리기 등) */
  adminToggleFederationGreen(gameId: string, targetPlayerId: string, federationIndex: number, adminCode: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('admin_toggle_federation_green', { gameId, targetPlayerId, federationIndex, adminCode }, (response: any) => {
        if (response?.error) reject(new Error(response.error));
        else resolve(!!response?.isGreen);
      });
    });
  },

  upgradeStructure(gameId: string, tileId: string, target: StructureType | 'academy_left' | 'academy_right') {
    const s = getSocket();
    s.emit('upgrade_structure', { gameId, tileId, target });
  },

  advanceTech(gameId: string, trackId: ResearchTrack) {
    const s = getSocket();
    s.emit('advance_tech', { gameId, trackId });
  },

  usePowerAction(gameId: string, actionId: string) {
    const s = getSocket();
    s.emit('use_power_action', { gameId, actionId });
  },

  useBalTakGaiaformerToQic(gameId: string) {
    const s = getSocket();
    s.emit('use_bal_tak_gaiaformer_to_qic', { gameId });
  },

  /** 가져올 수 있는 기술 타일이 0개일 때 선택 건너뛰기 (서버가 재검증) */
  skipTechTileSelection(gameId: string) {
    const s = getSocket();
    s.emit('skip_tech_tile_selection', { gameId });
  },

  useHadschHallasPIAction(gameId: string, actionId: string) {
    const s = getSocket();
    _optimisticFreeCount++; _lastFreeActionAt = Date.now();
    s.emit('use_hadsch_hallas_pi_action', { gameId, actionId });
  },

  passRound(gameId: string, newBonusTileId?: string) {
    const s = getSocket();
    s.emit('pass_round', { gameId, newBonusTileId });
  },

  selectBonusTile(gameId: string, bonusTileId: string) {
    const s = getSocket();
    s.emit('select_bonus_tile', { gameId, bonusTileId });
  },

  useBonusAction(gameId: string) {
    const s = getSocket();
    s.emit('use_bonus_action', { gameId });
  },

  burnPower(gameId: string, moveBrainToBowl3?: boolean) {
    const s = getSocket();
    const payload: { gameId: string; moveBrainToBowl3?: boolean } = { gameId };
    if (moveBrainToBowl3 !== undefined) payload.moveBrainToBowl3 = moveBrainToBowl3;
    _optimisticFreeCount++; _lastFreeActionAt = Date.now();
    s.emit('burn_power', payload);
  },

  convertResource(gameId: string, type: string, useBrain?: boolean) {
    const s = getSocket();
    const payload: { gameId: string; type: string; useBrain?: boolean } = { gameId, type };
    if (useBrain !== undefined) payload.useBrain = useBrain;
    _optimisticFreeCount++; _lastFreeActionAt = Date.now();
    s.emit('convert_resource', payload);
  },

  gainTechTile(gameId: string, tileId: string) {
    const s = getSocket();
    s.emit('gain_tech_tile', { gameId, tileId });
  },

  useTechAction(gameId: string, tileId: string) {
    const s = getSocket();
    s.emit('use_tech_action', { gameId, tileId });
  },

  selectTechTile(gameId: string, techTileId: string, trackId?: string, advanceToLevel5?: boolean) {
    const s = getSocket();
    const payload: { gameId: string; techTileId: string; trackId?: string; advanceToLevel5?: boolean } = { gameId, techTileId };
    if (trackId != null && trackId !== '') payload.trackId = trackId;
    if (advanceToLevel5 != null) payload.advanceToLevel5 = advanceToLevel5;
    s.emit('select_tech_tile', payload);
  },

  /** 고급 기술 타일 선택 (덮을 타일 선택 대기로 전환). trackId 없으면 7번째(추가) 고급 타일 */
  selectAdvancedTechTile(gameId: string, advancedTileId: string, trackId?: ResearchTrack) {
    const payload: { gameId: string; advancedTileId: string; trackId?: ResearchTrack } = { gameId, advancedTileId };
    if (trackId != null) payload.trackId = trackId;
    getSocket().emit('select_advanced_tech_tile', payload);
  },

  /** 고급 기술 타일로 덮을 일반 타일 확정 */
  confirmAdvancedTechCover(gameId: string, coverTileId: string) {
    getSocket().emit('confirm_advanced_tech_cover', { gameId, coverTileId });
  },

  undoFreeAction(gameId: string, steps?: number) {
    const s = getSocket();
    const payload: { gameId: string; steps?: number } = { gameId };
    if (steps != null && Number.isFinite(steps) && steps > 0) payload.steps = Math.floor(steps);
    const dec = Math.max(1, Math.floor(steps ?? 1));
    _optimisticFreeCount = Math.max(0, _optimisticFreeCount - dec);
    // 기준선은 여기서 내리지 않는다 — 응답이 오면 ackUndoApplied가 서버 값으로 맞춘다(클릭 시 내리면 첫 응답이 note로 되올림).
    _lastFreeActionAt = Date.now();
    _pendingUndo++;
    s.emit('undo_free_action', payload);
  },
  /** 응답 대기 중인 undo 수(Game.tsx stale-스킵 판정용) */
  pendingUndoCount(): number { return _pendingUndo; },
  /** undo 응답(카운트가 내려간 권위 패킷)을 하나 소화하고 기준선을 서버 값으로 맞춘다 */
  ackUndoApplied(serverCount: number): void { _pendingUndo = Math.max(0, _pendingUndo - 1); _lastAppliedServerFreeCount = Math.max(0, serverCount | 0); },

  // 낙관적 프리액션 동기화 헬퍼 (rubber-banding 방지) — Game.tsx의 game_updated 핸들러가 사용.
  getOptimisticFreeCount(): number { return _optimisticFreeCount; },
  lastOptimisticFreeActionAt(): number { return _lastFreeActionAt; },
  syncOptimisticFreeCount(serverCount: number): void { _optimisticFreeCount = Math.max(0, serverCount | 0); },
  // [러버밴딩 v2] 단조 진행 기준선. 적용한 최고 서버 카운트보다 낮은(stale) 패킷만 스킵.
  getLastAppliedServerFreeCount(): number { return _lastAppliedServerFreeCount; },
  noteAppliedServerFreeCount(n: number): void { _lastAppliedServerFreeCount = (n | 0) <= 0 ? 0 : Math.max(_lastAppliedServerFreeCount, n | 0); },
  resetAppliedServerFreeCount(): void { _lastAppliedServerFreeCount = 0; _pendingUndo = 0; },

  useSpecialAction(gameId: string, actionId: string) {
    const s = getSocket();
    s.emit('use_special_action', { gameId, actionId });
  },

  /** 팅커로이드: 라운드 시작 시 고른 Special 액션 확정 */
  tinkeroidChooseSpecial(gameId: string, actionId: string) {
    const s = getSocket();
    s.emit('tinkeroid_choose_special', { gameId, actionId });
  },

  /** 엠바스(Ambas) Special: 의회와 광산 위치 교체 (mineTileId = 교체할 광산 타일) */
  ambasSwapPiMine(gameId: string, mineTileId: string) {
    const s = getSocket();
    s.emit('ambas_swap_pi_mine', { gameId, mineTileId });
  },

  /** 매안(Bescods) Special: 가장 낮은 트랙 중 하나 +1 (trackId = 올릴 트랙) */
  bescodsAdvanceLowestTrack(gameId: string, trackId: string) {
    const s = getSocket();
    s.emit('bescods_advance_lowest_track', { gameId, trackId });
  },

  /** 파이락(Firaks) Special: 연구소→교역소 다운그레이드 + 트랙 1칸 (tileId = 연구소 타일, trackId = 올릴 트랙) */
  firaksDowngrade(gameId: string, tileId: string, trackId: string) {
    const s = getSocket();
    s.emit('firaks_downgrade', { gameId, tileId, trackId });
  },

  moweyipPlaceRing(gameId: string, tileId: string) {
    const s = getSocket();
    s.emit('moweyip_place_ring', { gameId, tileId });
  },

  enterSpaceship(gameId: string, tileId: string, useRangeBonus?: boolean, qicToUse?: number) {
    const s = getSocket();
    s.emit('enter_spaceship', { gameId, tileId, useRangeBonus: useRangeBonus ?? false, qicToUse: qicToUse ?? 0 });
  },

  useShipAction(gameId: string, shipTileId: string, actionIndex: number, targetTileId?: string) {
    const s = getSocket();
    s.emit('use_ship_action', { gameId, shipTileId, actionIndex, targetTileId });
  },

  confirmTwilightFederation(gameId: string, rewardId: string) {
    const s = getSocket();
    s.emit('confirm_twilight_federation', { gameId, rewardId });
  },

  cancelTwilightFederation(gameId: string) {
    const s = getSocket();
    s.emit('cancel_twilight_federation', { gameId });
  },

  takeTwilightArtifact(gameId: string, artifactId: string) {
    const s = getSocket();
    s.emit('take_twilight_artifact', { gameId, artifactId });
  },

  skipTFMarsGaiaProject(gameId: string) {
    const s = getSocket();
    s.emit('skip_tfmars_gaia_project', { gameId });
  },

  cancelEclipseResearch(gameId: string) {
    const s = getSocket();
    s.emit('cancel_eclipse_research', { gameId });
  },

  cancelEclipseAsteroidMine(gameId: string) {
    const s = getSocket();
    s.emit('cancel_eclipse_asteroid_mine', { gameId });
  },

  /** 우주선 연방 보상 무료광산 배치 포기 — 지을 곳이 없을 때(광산 8개 한도 등) 데드락 탈출 */
  skipSpaceshipFedMine(gameId: string) {
    const s = getSocket();
    s.emit('skip_spaceship_fed_mine', { gameId });
  },

  /** 2TF+무료광산: 지을 곳이 없을 때 배치 포기(아이타 교환 중이면 이걸로 1턴이 시작된다) */
  skipShipTechMine(gameId: string) {
    const s = getSocket();
    s.emit('skip_ship_tech_mine', { gameId });
  },

  eclipseAdvanceTrack(gameId: string, trackId: ResearchTrack) {
    const s = getSocket();
    s.emit('eclipse_advance_track', { gameId, trackId });
  },

  eclipseBuildAsteroidMine(gameId: string, tileId: string, qicToSpend = 0) {
    const s = getSocket();
    s.emit('eclipse_build_asteroid_mine', { gameId, tileId, qicToSpend });
  },

  federationToggleMode(gameId: string) {
    const s = getSocket();
    s.emit('federation_toggle_mode', { gameId });
  },

  federationToggleHex(gameId: string, tileId: string) {
    const s = getSocket();
    s.emit('federation_toggle_hex', { gameId, tileId });
  },

  /** 지금 연방 선택을 최소 위성 배치로 교체 (위성 경고창 '최적 배치로 바꾸기') */
  federationApplyOptimal(gameId: string) {
    const s = getSocket();
    s.emit('federation_apply_optimal', { gameId });
  },

  federationComplete(gameId: string, force = false) {
    const s = getSocket();
    s.emit('federation_complete', { gameId, force });
  },

  /** 연방 선언 시 불필요한 위성이 있을 때 서버가 보내는 경고 (force=true로 재요청하면 그대로 진행) */
  onFederationRedundantWarning(callback: (data: { count: number; minSatellites?: number; selected?: number }) => void) {
    const s = getSocket();
    s.on('federation_redundant_warning', callback);
    return () => s.off('federation_redundant_warning', callback);
  },

  federationSelectReward(gameId: string, rewardId: string) {
    const s = getSocket();
    s.emit('federation_select_reward', { gameId, rewardId });
  },

  /** Terran council: exchange tokens (4→QIC/K, 3→O, 1→C). Total cost must be ≤ tokenCount. */
  terranCouncilConfirmBenefits(gameId: string, qic: number, knowledge: number, ore: number, credits: number) {
    const s = getSocket();
    s.emit('terran_council_confirm_benefits', { gameId, qic, knowledge, ore, credits });
  },

  /** Itars PI: 4 tokens → 1 Tech Tile, or stop and return remaining to Bowl 1 */
  itarsGaiaformerExchangeChoice(gameId: string, takeTile: boolean) {
    const s = getSocket();
    s.emit('itars_gaiaformer_exchange_choice', { gameId, takeTile });
  },

  onGameUpdated(callback: (game: GameState) => void) {
    const s = getSocket();
    s.on('game_updated', callback);
    return () => s.off('game_updated', callback);
  },

  onGameDelta(callback: (message: GameDeltaMessage) => void) {
    const s = getSocket();
    s.on('game_delta', callback);
    return () => s.off('game_delta', callback);
  },

  onGameSync(callback: (message: GameSyncMessage) => void) {
    const s = getSocket();
    s.on('game_sync', callback);
    return () => s.off('game_sync', callback);
  },

  onGameError(callback: (err: { message: string }) => void) {
    const s = getSocket();
    s.on('game_error', callback);
    return () => s.off('game_error', callback);
  },

  onError(callback: (error: { message: string }) => void) {
    const s = getSocket();
    s.on('error', callback);
    return () => s.off('error', callback);
  },

  sendChat(gameId: string, text: string) {
    const s = getSocket();
    s.emit('send_chat', { gameId, text });
  },

  onChatMessage(callback: (msg: ChatMessage) => void) {
    const s = getSocket();
    s.on('chat_message', callback);
    return () => s.off('chat_message', callback);
  },

  /** [2026-10-01] 채팅 기록 — 게임 상태에 더는 실리지 않아 따로 받는다. 차단된 관전자면 blocked=true */
  getChatHistory(gameId: string): Promise<{ messages: ChatMessage[]; blocked: boolean }> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('get_chat_history', { gameId }, (r: any) => {
        if (r?.error) reject(new Error(r.error));
        else resolve({ messages: r?.messages ?? [], blocked: !!r?.blocked });
      });
    });
  },

  /** [2026-10-01] 플레이어: 관전자 채팅 차단/해제 */
  setSpectatorChatBlock(gameId: string, spectatorId: string, blocked: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = getSocket();
      s.emit('set_spectator_chat_block', { gameId, spectatorId, blocked }, (r: any) => {
        if (r?.error) reject(new Error(r.error)); else resolve();
      });
    });
  },

  /** 내가 채팅 차단됐을 때 / 풀렸을 때 */
  onChatBlockChange(callback: (blocked: boolean, gameId: string) => void) {
    const s = getSocket();
    const onB = (p: { gameId: string }) => callback(true, p?.gameId);
    const onU = (p: { gameId: string }) => callback(false, p?.gameId);
    s.on('chat_blocked', onB);
    s.on('chat_unblocked', onU);
    return () => { s.off('chat_blocked', onB); s.off('chat_unblocked', onU); };
  },

  /** 소켓이 (재)연결될 때 — 끊긴 동안 놓친 채팅을 다시 받기 위해 */
  onReconnect(callback: () => void) {
    const s = getSocket();
    s.on('connect', callback);
    return () => s.off('connect', callback);
  },

  onSpectatorKicked(callback: (payload: { gameId: string }) => void) {
    const s = getSocket();
    s.on('spectator_kicked', callback);
    return () => s.off('spectator_kicked', callback);
  },

  onGameDeleted(callback: (payload: { gameId: string }) => void) {
    const s = getSocket();
    s.on('game_deleted', callback);
    return () => s.off('game_deleted', callback);
  },
};
