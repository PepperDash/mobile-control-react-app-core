import { AnyAction, Dispatch, Middleware } from '@reduxjs/toolkit';
import axios, { AxiosError } from 'axios';
import { AppConfig, DeviceInterfaceInfo, Message, RoomData } from '../../types';
import sessionStorageKeys from '../../types/classes/session-storage-keys';
import { RoomState } from '../../types/state/state';
import { DeviceState } from '../../types/state/state/DeviceState';
import { loadValue, saveValue } from '../../utils/joinParamsService';
import {
  perfCount,
  perfEvent,
  perfGetCounts,
  perfMark,
  perfMeasure,
  perfNames,
  perfResetCounts,
} from '../../utils/perf';
import { appConfigActions, AppConfigState } from '../appConfig/appConfig.slice';
import { devicesActions } from '../devices/devices.slice';
import { roomsActions } from '../rooms/rooms.slice';
import {
  runtimeConfigActions,
  RuntimeConfigState,
  UserCode,
} from '../runtimeConfig/runtimeConfig.slice';
import { ITouchPanel, touchPanelActions } from '../touchPanel/touchPanel.slice';
import { uiActions, UiConfigState } from '../ui/ui.slice';

const httpClient = axios.create();

// Add a random query parameter to every request to bust processor/browser caches
httpClient.interceptors.request.use((config) => {
  config.params = {
    ...config.params,
    _: Date.now().toString(36) + Math.random().toString(36).slice(2),
  };
  return config;
});

// Define RootState locally to avoid circular dependency
type LocalRootState = {
  appConfig: AppConfigState;
  runtimeConfig: RuntimeConfigState;
  rooms: Record<string, RoomState>;
  devices: Record<string, DeviceState>;
  ui: UiConfigState;
  touchPanel: ITouchPanel;
};

/**
 * WebSocket middleware action types
 */
export const WS_CONNECT = 'websocket/connect';
export const WS_DISCONNECT = 'websocket/disconnect';
export const WS_SEND_MESSAGE = 'websocket/sendMessage';
export const WS_ADD_EVENT_HANDLER = 'websocket/addEventHandler';
export const WS_REMOVE_EVENT_HANDLER = 'websocket/removeEventHandler';
export const WS_RECONNECT = 'websocket/reconnect';

/**
 * WebSocket middleware action creators
 */
export const wsConnect = () => ({ type: WS_CONNECT });
export const wsDisconnect = () => ({ type: WS_DISCONNECT });
export const wsSendMessage = (messageType: string, content: unknown) => ({
  type: WS_SEND_MESSAGE,
  payload: { messageType, content },
});
export const wsAddEventHandler = (
  eventType: string,
  key: string,
  callback: (data: Message) => void,
) => ({
  type: WS_ADD_EVENT_HANDLER,
  payload: { eventType, key, callback },
});
export const wsRemoveEventHandler = (eventType: string, key: string) => ({
  type: WS_REMOVE_EVENT_HANDLER,
  payload: { eventType, key },
});
export const wsReconnect = () => ({ type: WS_RECONNECT });

/**
 * Case-insensitive check for the `zoomRoom` URL query parameter (e.g.
 * `?zoomRoom=true`). Mirrors `isZoomRoomRequested()` in
 * services/webXPanel/webXPanel.ts — when true, this app is running as a
 * Zoom Room Controller (ZRC) device panel, and the join token must be parsed
 * from the MC app URL delivered via serial join 1 rather than this page's own
 * window.location.
 */
const isZoomRoom = (): boolean => {
  try {
    const qp = new URLSearchParams(window.location.search);
    for (const [key, value] of qp) {
      if (key.toLowerCase() === 'zoomroom') {
        return value.toLowerCase() === 'true';
      }
    }
  } catch {
    // `window` may be unavailable in a non-browser context.
  }
  return false;
};

/**
 * Case-insensitive check for the `xPanel` URL query parameter (e.g.
 * `?xPanel=true`). Mirrors `isXPanelRequested()` in
 * services/webXPanel/webXPanel.ts — signals the app is running as a plain
 * WebXPanel device panel (no Zoom Room cross-frame handshake), but otherwise
 * needs the same join token via serial join 1 as Zoom Room mode.
 */
const isXPanel = (): boolean => {
  try {
    const qp = new URLSearchParams(window.location.search);
    for (const [key, value] of qp) {
      if (key.toLowerCase() === 'xpanel') {
        return value.toLowerCase() === 'true';
      }
    }
  } catch {
    // `window` may be unavailable in a non-browser context.
  }
  return false;
};

/**
 * True when the app is running as a WebXPanel device panel of any kind —
 * either a Zoom Room Controller (`?zoomRoom=true`) or a plain WebXPanel
 * (`?xPanel=true`). In both cases the join token must be parsed from the MC
 * app URL delivered via serial join 1 rather than this page's own
 * window.location, and the local config is fetched relative to `./` rather
 * than the app's base path.
 */
const isDevicePanel = (): boolean => isZoomRoom() || isXPanel();

/**
 * Builds a user-facing error message for a failed HTTP request. Axios (and
 * the browser XHR/fetch APIs underneath it) do not expose SSL/TLS
 * certificate error details to JS, so a request that fails with no response
 * (AxiosError with no `response`) is most commonly caused by an untrusted /
 * self-signed certificate on an https:// endpoint, a CSP/mixed-content
 * block, or the server being unreachable. Surface that possibility so it's
 * visible in the UI instead of only in the console.
 */
const describeRequestError = (err: unknown, url?: string): string => {
  const target =
    url ?? (err instanceof AxiosError ? err.config?.url : undefined);

  if (err instanceof AxiosError) {
    if (err.response) {
      return `Request to ${target ?? 'server'} failed: ${err.response.status} ${
        err.response.statusText
      }`;
    }

    return (
      `Network error contacting ${target ?? 'server'}: ${err.message}. ` +
      'If the URL uses https://, this is often caused by an untrusted/' +
      'self-signed SSL certificate, a CSP/mixed-content block, or the ' +
      'server being unreachable.'
    );
  }

  if (err instanceof Error) {
    return err.message;
  }

  return String(err);
};

/**
 * Parses the `token` query parameter out of the MC app URL delivered via
 * serial join 1 (Csig s/1). Used when running as a Zoom Room device panel so
 * the WebSocket/API calls authenticate using the token embedded in that URL
 * instead of the token on this page's own window.location.
 */
const getTokenFromMcAppUrl = (mcAppUrl?: string): string | null => {
  if (!mcAppUrl) {
    return null;
  }

  try {
    return new URL(mcAppUrl).searchParams.get('token');
  } catch {
    const queryIndex = mcAppUrl.indexOf('?');
    if (queryIndex === -1) {
      return null;
    }
    return new URLSearchParams(mcAppUrl.substring(queryIndex)).get('token');
  }
};

/**
 * WebSocket middleware state
 */
interface WebSocketMiddlewareState {
  client: WebSocket | null;
  token: string | null;
  waitingToReconnect: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  eventHandlers: Record<string, Record<string, (data: Message) => void>>;
  roomStatusRetryTimer: NodeJS.Timeout | null;
  roomStatusRetryDeadline: number | null;
  roomStatusRetryRoomKey: string | undefined;
  /** Perf: whether the current socket has received its first room message yet. */
  perfRoomMessageSeen: boolean;
  /** Perf: whether this page has reported its first completed sync yet. */
  perfInitialSyncReported: boolean;
  /** Perf: size of the most recent batch request, reported with its completion. */
  perfBatch: {
    devices: number;
    paths: number;
    aggregate: boolean;
    requestId?: string;
  } | null;
}

/** Content of `/system/batchDeviceStatus`: every reply to an aggregated batch request, in one message. */
interface AggregatedBatchContent {
  requestId?: string;
  messages?: Message[];
  syncComplete?: boolean;
}

const BATCH_FULL_STATUS = '/system/batchDeviceFullStatus';

/** Counts the devices and action paths in a batch request's content, for perf context. */
const describeBatch = (
  content: unknown,
): { devices: number; paths: number; aggregate: boolean; requestId?: string } => {
  const c = content as {
    devices?: Record<string, unknown[]>;
    deviceKeys?: unknown[];
    aggregate?: boolean;
    requestId?: string;
  } | null;
  const aggregate = c?.aggregate === true;
  const requestId = c?.requestId;
  if (c?.devices) {
    const lists = Object.values(c.devices);
    return {
      devices: lists.length,
      paths: lists.reduce<number>(
        (sum, paths) => sum + (Array.isArray(paths) ? paths.length : 0),
        0,
      ),
      aggregate,
      requestId,
    };
  }
  const keys = c?.deviceKeys?.length ?? 0;
  return { devices: keys, paths: keys, aggregate, requestId };
};

// Bounded retry window for the initial room-status request (see scheduleRoomStatusRequest).
const ROOM_STATUS_RETRY_INTERVAL_MS = 1500;
const ROOM_STATUS_RETRY_TIMEOUT_MS = 15000;

/**
 * Creates the WebSocket middleware
 */
export const createWebSocketMiddleware = (): Middleware<
  Record<string, never>,
  LocalRootState
> => {
  const state: WebSocketMiddlewareState = {
    client: null,
    token: null,
    waitingToReconnect: false,
    reconnectTimer: null,
    eventHandlers: {},
    roomStatusRetryTimer: null,
    roomStatusRetryDeadline: null,
    roomStatusRetryRoomKey: undefined,
    perfRoomMessageSeen: false,
    perfInitialSyncReported: false,
    perfBatch: null,
  };

  const { marks: m, measures: pm, counters: pc } = perfNames;

  /**
   * Initialize the app configuration
   */
  const initialize = async (dispatch: Dispatch): Promise<boolean> => {
    dispatch(uiActions.setConnectionStage('loading-config'));

    try {
      const basePath = location.pathname
        .split('/')
        .filter((path) => path.length > 0 && !path.includes('.'));

      if (basePath.length >= 5) {
        basePath.length = 5;
      } else {
        basePath.length = 2;
      }

      const baseURL = isDevicePanel() ? './' : `/${basePath.join('/')}`;
      const configUrl = `${baseURL}/_local-config/_config.local.json`;

      // Get the local config and set it in the store
      let configData: AppConfig | undefined;
      try {
        perfMark(m.configStart);
        const configRes = await httpClient.get<AppConfig>(
          '/_local-config/_config.local.json',
          { baseURL },
        );
        perfMark(m.configEnd);
        perfMeasure(pm.config, m.configStart, m.configEnd);

        if (configRes.status === 200 && configRes.data) {
          configData = configRes.data;
          dispatch(appConfigActions.setAppConfig(configData));
        }
      } catch (error) {
        console.error('Error getting config', error);
        dispatch(uiActions.setConnectionStage('error'));
        dispatch(
          uiActions.setErrorMessage(describeRequestError(error, configUrl)),
        );
        return true;
      }

      if (configData) {
        const apiPath = configData.apiPath;
        dispatch(uiActions.setConnectionStage('loading-version'));
        try {
          // Get the runtime version info and set it in the store
          perfMark(m.versionStart);
          const versionRes = await httpClient.get<RuntimeConfigState>(
            `${apiPath}/version`,
          );
          perfMark(m.versionEnd);
          perfMeasure(pm.version, m.versionStart, m.versionEnd);
          if (versionRes.status === 200 && versionRes.data) {
            dispatch(runtimeConfigActions.setRuntimeConfig(versionRes.data));
          }
        } catch (error) {
          console.error('Error getting version info', error);
          dispatch(uiActions.setConnectionStage('error'));
          dispatch(
            uiActions.setErrorMessage(
              describeRequestError(error, `${apiPath}/version`),
            ),
          );
        }
      }
    } catch (error) {
      console.error('Error getting config', error);
      dispatch(uiActions.setConnectionStage('error'));
      dispatch(uiActions.setErrorMessage(describeRequestError(error)));
    }

    return true;
  };

  /**
   * Gets the room data from the api and stores it in the store
   */
  const getRoomData = async (
    apiPath: string,
    token: string,
    dispatch: Dispatch,
  ): Promise<RoomData | null> => {
    try {
      perfMark(m.joinStart);
      const res = await httpClient.get<RoomData>(
        `${apiPath}/ui/joinroom?token=${token}`,
      );
      perfMark(m.joinEnd);
      perfMeasure(pm.join, m.joinStart, m.joinEnd);

      if (res.status === 200 && res.data) {
        dispatch(runtimeConfigActions.setRoomData(res.data));
        return res.data;
      }

      return null;
    } catch (err) {
      console.log(err);

      if (
        err instanceof AxiosError &&
        err.response &&
        err.response.status === 498
      ) {
        console.error('Invalid token. Unable to join room');
        dispatch(uiActions.setConnectionStage('error'));
        dispatch(
          uiActions.setErrorMessage(
            `Token ${token} is invalid. Unable to join room`,
          ),
        );
        return null;
      }

      console.error('Error getting room data', err);
      dispatch(uiActions.setConnectionStage('error'));
      dispatch(
        uiActions.setErrorMessage(
          describeRequestError(err, `${apiPath}/ui/joinroom`)
        )
      );
      return null;
    }
  };

  /**
   * Start continuous reconnection attempts
   */
  const startReconnectionLoop = (dispatch: Dispatch) => {
    // Clear any existing reconnection timer
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    console.log('WebSocket middleware: Starting reconnection loop...');

    state.reconnectTimer = setTimeout(() => {
      state.waitingToReconnect = false;
      state.reconnectTimer = null;
      console.log('WebSocket middleware: Attempting automatic reconnection...');
      dispatch(wsConnect());
    }, 5000);
  };

  /**
   * Stop continuous reconnection attempts
   */
  const stopReconnectionLoop = () => {
    if (state.reconnectTimer) {
      console.log('WebSocket middleware: Stopping reconnection loop');
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  };

  /**
   * Clear state data on disconnect
   */
  const clearStateDataOnDisconnect = (dispatch: Dispatch) => {
    clearRoomStatusRetry();
    dispatch(uiActions.setShowReconnect(true));
    dispatch(runtimeConfigActions.setWebsocketIsConnected(false));
    dispatch(devicesActions.clearDevices());
    dispatch(roomsActions.clearRooms());
    dispatch(uiActions.clearAllModals());
    dispatch(uiActions.clearSyncState());
  };

  /**
   * Resolves which room to ask for status.
   *
   * `runtimeConfig.currentRoomKey` is what the UI renders (see selectRoomKey/useRoomKey), and it
   * is the one the room combiner remaps: joining with a token for `roomB` while rooms A/B/C are
   * combined returns `roomB` from /ui/joinroom but pushes `/system/roomKey` = `roomABC`. Falling
   * back to `roomData.roomKey` first meant the two triggers below that pass no key asked for the
   * pre-combination room, so the room the UI was rendering never received any state.
   */
  const resolveRoomKey = (
    getState: () => LocalRootState,
    roomKey?: string,
  ): string => {
    const { runtimeConfig } = getState();

    return roomKey || runtimeConfig.currentRoomKey || runtimeConfig.roomData.roomKey;
  };

  /**
   * Request room status - automatically called when connection and room data are ready.
   * Returns true once the request was actually sent, false if a precondition wasn't ready yet
   * (caller decides whether to retry).
   */
  const requestRoomStatus = (
    getState: () => LocalRootState,
    roomKey?: string,
  ): boolean => {
    const rootState = getState();
    const currentRoomKey = resolveRoomKey(getState, roomKey);
    const { clientId } = rootState.runtimeConfig.roomData;
    const isConnected = rootState.runtimeConfig.websocket.isConnected;
    const essentialsVersion =
      rootState.runtimeConfig.roomData.config?.runtimeInfo.essentialsVersion;

    console.log('WebSocket middleware: Essentials version', {
      essentialsVersion,
    });

    const isEssentialsV3 = essentialsVersion?.startsWith('3.');

    // Bug fix: this previously checked the raw (often-undefined) `roomKey` parameter instead of
    // the computed `currentRoomKey`, which made two of the three callers below permanently no-op.
    // The store's isConnected flag can still be true from the previous socket while a
    // replacement (e.g. after a device-panel token rotation) is opening, so also require the
    // current socket to be open; send() on a CONNECTING socket throws.
    if (
      !currentRoomKey ||
      !isConnected ||
      !clientId ||
      state.client?.readyState !== WebSocket.OPEN
    ) {
      console.log('WebSocket middleware: Cannot request room status', {
        hasRoomKey: !!currentRoomKey,
        isConnected,
        hasClientId: !!clientId,
        socketOpen: state.client?.readyState === WebSocket.OPEN,
      });
      return false;
    }

    console.log(
      'WebSocket middleware: Requesting status from room:',
      currentRoomKey,
    );

    if (isEssentialsV3) {
      console.log(
        'WebSocket middleware: Essentials V3 detected, requesting additional status...',
      );

      state.client.send(
        JSON.stringify({
          type: `/room/${currentRoomKey}/fullStatus`,
          clientId,
          content: null,
        }),
      );
    } else {
      state.client.send(
        JSON.stringify({
          type: `/room/${currentRoomKey}/status`,
          clientId,
          content: null,
        }),
      );
    }

    return true;
  };

  /**
   * Clears any pending room-status retry timer/deadline without touching the connection.
   */
  const clearRoomStatusRetry = () => {
    if (state.roomStatusRetryTimer) {
      clearTimeout(state.roomStatusRetryTimer);
      state.roomStatusRetryTimer = null;
    }
    state.roomStatusRetryDeadline = null;
    state.roomStatusRetryRoomKey = undefined;
  };

  /**
   * Requests room status, retrying on a short interval if a precondition (isConnected/clientId/
   * roomKey) wasn't ready yet. Bounded to ROOM_STATUS_RETRY_TIMEOUT_MS - if it still hasn't
   * succeeded by then, forces a full reconnect (closes the socket so the existing onclose
   * teardown/auto-reconnect logic runs) rather than retrying silently forever, since that would
   * just mask a genuine failure instead of ever recovering.
   */
  const scheduleRoomStatusRequest = (
    dispatch: Dispatch,
    getState: () => LocalRootState,
    roomKey?: string,
  ) => {
    const targetRoomKey = resolveRoomKey(getState, roomKey);

    // A retry cycle for this same room is already in flight - let it continue rather than
    // resetting its deadline every time one of the three triggers fires.
    if (state.roomStatusRetryTimer && state.roomStatusRetryRoomKey === targetRoomKey) {
      return;
    }

    clearRoomStatusRetry();
    state.roomStatusRetryRoomKey = targetRoomKey;
    state.roomStatusRetryDeadline = Date.now() + ROOM_STATUS_RETRY_TIMEOUT_MS;

    const attempt = () => {
      state.roomStatusRetryTimer = null;

      if (requestRoomStatus(getState, targetRoomKey)) {
        clearRoomStatusRetry();
        return;
      }

      if (Date.now() >= (state.roomStatusRetryDeadline ?? 0)) {
        console.error(
          'WebSocket middleware: Room status request never succeeded within the retry window - forcing reconnect',
        );
        clearRoomStatusRetry();
        state.client?.close(1000, 'room status retry timeout');
        return;
      }

      state.roomStatusRetryTimer = setTimeout(attempt, ROOM_STATUS_RETRY_INTERVAL_MS);
    };

    state.roomStatusRetryTimer = setTimeout(attempt, 100);
  };

  /**
   * Connect to the WebSocket
   */
  const connect = async (
    dispatch: Dispatch,
    getState: () => LocalRootState,
  ) => {
    console.log('WebSocket middleware: Attempting to connect...');

    const rootState = getState();
    const { apiPath } = rootState.appConfig.config;
    const { serverIsRunningOnProcessorHardware } = rootState.runtimeConfig;

    if (!apiPath || !state.token) {
      console.log(
        'WebSocket middleware: Cannot connect - missing requirements',
        {
          hasApiPath: !!apiPath,
          hasToken: !!state.token,
        },
      );

      // Without an apiPath or token there is nothing further this middleware
      // can do on its own, and previously this returned silently, leaving
      // the UI stuck on "Connecting..." with no indication of why. Surface
      // the reason so it's visible instead of only in the console.
      if (!apiPath) {
        dispatch(uiActions.setConnectionStage('error'));
        dispatch(
          uiActions.setErrorMessage(
            'Unable to connect: app configuration failed to load (no apiPath). Check that _local-config/_config.local.json is reachable and valid.'
          )
        );
      } else {
        dispatch(uiActions.setConnectionStage('waiting-for-token'));
        dispatch(
          uiActions.setErrorMessage(
            'No connection token found. Reopen this app using a valid Mobile Control link (with a ?token= parameter).'
          )
        );
      }
      return;
    }

    // Check if already connected or currently connecting
    if (state.client || state.waitingToReconnect) {
      console.log(
        'WebSocket middleware: Already connected/connecting, skipping',
        {
          hasClient: !!state.client,
          waitingToReconnect: state.waitingToReconnect,
        },
      );
      return;
    }

    // Mark as connecting to prevent concurrent attempts
    state.waitingToReconnect = true;
    dispatch(uiActions.setConnectionStage('loading-room'));

    try {
      const roomData = await getRoomData(apiPath, state.token, dispatch);

      if (!roomData) {
        console.log(
          'WebSocket middleware: Failed to get room data, will retry...',
        );
        dispatch(uiActions.setConnectionStage('retrying'));
        startReconnectionLoop(dispatch);
        return;
      }

      console.log('WebSocket middleware: Connecting to websocket');
      dispatch(uiActions.setConnectionStage('connecting-websocket'));

      const wsPath = apiPath.replace('http', 'ws');
      const url = `${wsPath}/ui/join/${state.token}?clientId=${roomData.clientId}`;

      perfMark(m.wsCreated);
      const newWs = new WebSocket(url);
      state.client = newWs;

      newWs.onopen = (ev: Event) => {
        console.log('WebSocket middleware: Connected', ev.type, ev.target);
        perfMark(m.wsOpen);
        perfMeasure(pm.wsOpen, m.wsCreated, m.wsOpen);
        // Counters describe this socket only.
        perfResetCounts('ws.');
        state.perfRoomMessageSeen = false;
        state.waitingToReconnect = false;
        stopReconnectionLoop();

        // Delay setting connected state to avoid flashing during failed reconnection attempts
        setTimeout(() => {
          // Only set connected if this WebSocket is still the current client
          if (state.client === newWs && newWs.readyState === WebSocket.OPEN) {
            dispatch(runtimeConfigActions.setWebsocketIsConnected(true));
            dispatch(uiActions.setConnectionStage('connected'));
          }
        }, 100);
      };

      newWs.onerror = (err) => {
        console.error('WebSocket middleware: Error', err);
        dispatch(uiActions.setConnectionStage('error'));
        // Note: onclose will be called after onerror and will handle cleanup/reconnection
        clearStateDataOnDisconnect(dispatch);
      };

      newWs.onclose = (closeEvent: CloseEvent): void => {
        console.log(
          'WebSocket middleware: Disconnected',
          closeEvent.reason,
          closeEvent.code,
        );

        // Handle explicit client-side close
        if (closeEvent.code === 4100) {
          console.log('WebSocket middleware: Closed by client (cleanup)');
          stopReconnectionLoop();
          // Skip cleanup if a newer connection has already taken over (e.g. a
          // token rotation triggered an immediate reconnect) so this stale
          // close event doesn't clobber the new connection's state.
          if (state.client === newWs) {
            clearStateDataOnDisconnect(dispatch);
          }
          return;
        }

        state.waitingToReconnect = true;

        // Custom close codes that should NOT auto-reconnect
        if (closeEvent.code === 4000) {
          console.log('WebSocket middleware: User code changed');
          stopReconnectionLoop();
          dispatch(
            runtimeConfigActions.setUserCode({ userCode: '', qrUrl: '' }),
          );
          dispatch(uiActions.setConnectionStage('error'));
          dispatch(
            uiActions.setErrorMessage(
              'User code changed. Click reconnect to enter the new code',
            ),
          );
          clearStateDataOnDisconnect(dispatch);
          return;
        }

        if (closeEvent.code === 4002) {
          console.log('WebSocket middleware: Room combination changed');
          stopReconnectionLoop();
          dispatch(uiActions.setConnectionStage('error'));
          dispatch(
            uiActions.setErrorMessage(
              'Room combination changed. Click Reconnect to re-join the room',
            ),
          );
          clearStateDataOnDisconnect(dispatch);
          return;
        }

        // Handle code 4001 based on touchpanel key presence
        if (closeEvent.code === 4001) {
          const currentState = getState() as LocalRootState;
          const hasTouchpanelKey = !!currentState.runtimeConfig?.touchpanelKey;

          if (hasTouchpanelKey) {
            console.log(
              'WebSocket middleware: Code 4001 received with touchpanel key present, will auto-reconnect',
            );
            // Will fall through to auto-reconnect logic below
          } else if (!serverIsRunningOnProcessorHardware) {
            console.log(
              'WebSocket middleware: Processor disconnected (no touchpanel key, not on processor hardware)',
            );
            stopReconnectionLoop();
            dispatch(uiActions.setConnectionStage('error'));
            dispatch(
              uiActions.setErrorMessage(
                'Processor has disconnected. Click Reconnect to continue.',
              ),
            );
            clearStateDataOnDisconnect(dispatch);
            return;
          } else {
            console.log(
              'WebSocket middleware: Code 4001 on processor hardware (no touchpanel key), will auto-reconnect',
            );
            // Will fall through to auto-reconnect logic below
          }
        }

        // All other close codes (including 1000 and 4001 on processor hardware) will auto-reconnect
        if (state.client) {
          console.log(
            'WebSocket middleware: Closed by server, will auto-reconnect',
          );
        } else {
          console.log('WebSocket middleware: Closed by client');
          return;
        }

        // Clear the client reference immediately so reconnection can proceed
        state.client = null;

        console.log('WebSocket middleware: Clearing state on disconnect');
        dispatch(uiActions.setConnectionStage('retrying'));
        dispatch(
          uiActions.setErrorMessage(
            'Connection lost. Attempting to reconnect...',
          ),
        );
        dispatch(runtimeConfigActions.setWebsocketIsConnected(false));
        dispatch(devicesActions.clearDevices());
        dispatch(roomsActions.clearRooms());
        dispatch(uiActions.clearAllModals());
        dispatch(uiActions.clearSyncState());

        // Start continuous reconnection attempts
        startReconnectionLoop(dispatch);
      };

      /**
       * Marks a batch status request complete - from `/system/initialSyncComplete`, or the end of an
       * aggregated `/system/batchDeviceStatus` - and reports its timing and message counts.
       */
      const completeSync = (extraContext?: Record<string, unknown>) => {
        dispatch(uiActions.addSyncState('initialSyncComplete'));

        const initial = !state.perfInitialSyncReported;
        state.perfInitialSyncReported = true;
        if (initial) perfMark(m.initialSyncComplete);

        const context = {
          initial,
          ...state.perfBatch,
          ...perfGetCounts('batch.'),
          ...perfGetCounts('ws.'),
          ...extraContext,
        };
        perfMeasure(pm.batch, m.batchSent, undefined, context);
        perfEvent(perfNames.events.batchComplete, context);
      };

      newWs.onmessage = (e) => {
        try {
          const size = typeof e.data === 'string' ? e.data.length : 0;
          perfCount(pc.messages);
          perfCount(pc.bytes, size);
          perfCount(pc.batchMessages);
          perfCount(pc.batchBytes, size);

          const message: Message = JSON.parse(e.data);

          // only print message in dev mode
          if (import.meta.env.DEV)
            console.log('WebSocket middleware: Message received', message);

          if (message.type === 'close') {
            newWs.close(4001, message.content as string);
            return;
          }

          if (message.type.startsWith('/system/')) {
            switch (message.type) {
              case '/system/touchpanelKey':
                dispatch(
                  runtimeConfigActions.setTouchpanelKey(
                    message.content as string,
                  ),
                );
                break;
              case '/system/roomKey':
                dispatch(roomsActions.clearRooms());
                dispatch(devicesActions.clearDevices());
                dispatch(uiActions.clearSyncState());
                dispatch(
                  runtimeConfigActions.setCurrentRoomKey(
                    message.content as string,
                  ),
                );
                break;
              case '/system/userCodeChanged':
                dispatch(
                  runtimeConfigActions.setUserCode(message.content as UserCode),
                );
                break;
              case '/system/roomCombinationChanged':
                window.location.reload();
                break;
              case '/system/deviceInterfaces': {
                const interfaces: {
                  deviceInterfaces: { [key: string]: DeviceInterfaceInfo };
                } = message.content as {
                  deviceInterfaces: { [key: string]: DeviceInterfaceInfo };
                };

                dispatch(
                  runtimeConfigActions.setDeviceInterfaces(
                    interfaces.deviceInterfaces,
                  ),
                );
                break;
              }
              case '/system/initialSyncComplete':
                completeSync();
                break;
              case '/system/batchDeviceStatus': {
                // An aggregated reply to a batch status request: every device and room status in
                // one message. Apply each slice's updates as one dispatch, so the store - and the
                // UI - update once instead of once per message.
                const batch = (message.content ?? {}) as AggregatedBatchContent;
                const replies = batch.messages ?? [];
                const roomReplies = replies.filter((r) => r.type?.startsWith('/room/'));
                const deviceReplies = replies.filter((r) => r.type?.startsWith('/device/'));
                const otherReplies = replies.length - roomReplies.length - deviceReplies.length;

                if (roomReplies.length > 0) {
                  if (!state.perfRoomMessageSeen) {
                    state.perfRoomMessageSeen = true;
                    perfMark(m.firstRoomMessage);
                    perfMeasure(pm.roomState, m.wsOpen, m.firstRoomMessage);
                  }
                  perfCount(pc.roomDispatches);
                  dispatch(roomsActions.setManyRoomStates(roomReplies));
                }
                if (deviceReplies.length > 0) {
                  perfCount(pc.deviceDispatches);
                  perfCount(pc.batchDeviceDispatches);
                  dispatch(devicesActions.setManyDeviceStates(deviceReplies));
                }
                if (otherReplies > 0 && import.meta.env.DEV) {
                  console.log(
                    'WebSocket middleware: Aggregated batch contained replies that are neither room nor device status',
                    replies.filter(
                      (r) => !r.type?.startsWith('/room/') && !r.type?.startsWith('/device/'),
                    ),
                  );
                }

                if (batch.syncComplete) {
                  completeSync({ aggregatedReplies: replies.length });
                }
                break;
              }
              default:
                console.log(
                  'WebSocket middleware: Unhandled system message',
                  message,
                );
                break;
            }
          } else if (message.type.startsWith('/event/')) {
            // only print message in dev mode
            if (import.meta.env.DEV) {
              console.log(
                'WebSocket middleware: Event message received',
                message,
              );
            }
            const handlers = state.eventHandlers[message.type];

            if (!handlers) {
              console.log(
                'WebSocket middleware: No handlers found for event type',
                message.type,
              );
            }

            if (handlers) {
              Object.values(handlers).forEach((handler) => {
                try {
                  handler(message);
                } catch (err) {
                  console.error(
                    'WebSocket middleware: Event handler error',
                    err,
                  );
                }
              });
            }
          } else if (message.type.startsWith('/room/')) {
            if (!state.perfRoomMessageSeen) {
              state.perfRoomMessageSeen = true;
              perfMark(m.firstRoomMessage);
              perfMeasure(pm.roomState, m.wsOpen, m.firstRoomMessage);
            }
            perfCount(pc.roomDispatches);
            dispatch(roomsActions.setRoomState(message));
          } else if (message.type.startsWith('/device/')) {
            perfCount(pc.deviceDispatches);
            perfCount(pc.batchDeviceDispatches);
            dispatch(devicesActions.setDeviceState(message));
          }
        } catch (err) {
          console.error('WebSocket middleware: Message handling error', err);
        }
      };

      // Reset the connecting flag on successful connection
      state.waitingToReconnect = false;
    } catch (error) {
      console.error('WebSocket middleware: Connection error', error);
      dispatch(uiActions.setConnectionStage('error'));
      dispatch(uiActions.setErrorMessage(describeRequestError(error)));
      state.waitingToReconnect = false;
      state.client = null;
    }
  };

  /**
   * Disconnect from the WebSocket
   */
  const disconnect = () => {
    if (state.client) {
      console.log('WebSocket middleware: Disconnecting');
      stopReconnectionLoop();
      clearRoomStatusRetry();
      state.client.close(4100, 'Client requested disconnect');
      state.client = null;
    }
  };

  /**
   * Send a message through the WebSocket
   */
  const sendMessage = (
    messageType: string,
    content: unknown,
    getState: () => LocalRootState,
  ) => {
    const rootState = getState();
    const isConnected = rootState.runtimeConfig.websocket.isConnected;
    const clientId = rootState.runtimeConfig.roomData.clientId;

    // See requestRoomStatus: isConnected can be stale while a replacement socket is opening.
    if (state.client?.readyState === WebSocket.OPEN && isConnected) {
      if (messageType === BATCH_FULL_STATUS) {
        // Time and count each batch from the moment it is sent. The server's reply
        // (initialSyncComplete) carries no request id, so overlapping batches are attributed to
        // the most recent one.
        state.perfBatch = describeBatch(content);
        perfResetCounts('batch.');
        perfMark(m.batchSent);
      }
      state.client.send(
        JSON.stringify({ type: messageType, clientId, content }),
      );
    } else {
      console.warn('WebSocket middleware: Cannot send message - not connected');
    }
  };

  /**
   * Add an event handler
   */
  const addEventHandler = (
    eventType: string,
    key: string,
    callback: (data: Message) => void,
  ) => {
    if (!state.eventHandlers[eventType]) {
      state.eventHandlers[eventType] = {};
    }

    state.eventHandlers[eventType][key] = callback;
    console.log('WebSocket middleware: Event handler added', eventType, key);
  };

  /**
   * Remove an event handler
   */
  const removeEventHandler = (eventType: string, key: string) => {
    if (state.eventHandlers[eventType]) {
      delete state.eventHandlers[eventType][key];
      console.log(
        'WebSocket middleware: Event handler removed',
        eventType,
        key,
      );
    }
  };

  /**
   * Reconnect to the WebSocket
   */
  const reconnect = (getState: () => LocalRootState) => {
    const rootState = getState();
    const { gatewayAppPath } = rootState.appConfig.config;
    const roomKey = rootState.runtimeConfig.roomData.roomKey;
    const systemUuid = rootState.runtimeConfig.roomData.systemUuid;
    const userCode = rootState.runtimeConfig.roomData.userCode;

    const newUrl = `${gatewayAppPath}?uuid=${systemUuid}&roomKey=${roomKey}`;
    window.location.href = userCode ? `${newUrl}&Code=${userCode}` : newUrl;
  };

  /**
   * The middleware function
   */
  return (store) => (next) => (action) => {
    const result = next(action);

    // Type guard to check if action has required properties
    if (!action || typeof action !== 'object' || !('type' in action)) {
      return result;
    }

    const typedAction = action as AnyAction;

    // Handle actions asynchronously
    (async () => {
      switch (typedAction.type) {
        case WS_CONNECT: {
          // Initialize config first (parallel with token resolution below)
          await initialize(store.dispatch);

          if (isDevicePanel()) {
            // Token comes from the MC app URL delivered via serial join 1,
            // not from this page's own window.location
            const mcAppUrl = (store.getState() as LocalRootState).touchPanel
              ?.mcAppUrl;
            const joinToken = getTokenFromMcAppUrl(mcAppUrl);

            if (!joinToken) {
              console.log(
                'WebSocket middleware: Device panel mode - no token available yet from mcAppUrl, waiting for join 1 update'
              );
              state.token = null;
              store.dispatch(uiActions.setConnectionStage('waiting-for-token'));
              break;
            }

            console.log(
              'WebSocket middleware: Using token parsed from mcAppUrl (device panel mode)'
            );
            state.token = joinToken;
            // sessionStorage isn't available on Crestron panels, not sure on other devices that run Zoom Room Controller and allow loading Zoom Room Control Applications
          } else {
            // Get token from URL or session storage
            const qp = new URLSearchParams(window.location.search);
            let joinToken = qp.get('token');

            if (joinToken) {
              console.log('WebSocket middleware: Saving token');
              saveValue(sessionStorageKeys.uuid, joinToken);
            } else {
              joinToken = loadValue(sessionStorageKeys.uuid);
              console.log('WebSocket middleware: Loading token');
            }

            state.token = joinToken;
          }

          // Connect
          await connect(store.dispatch, store.getState);
          break;
        }

        case WS_DISCONNECT:
          disconnect();
          break;

        case WS_SEND_MESSAGE:
          sendMessage(
            typedAction.payload.messageType,
            typedAction.payload.content,
            store.getState,
          );
          break;

        case WS_ADD_EVENT_HANDLER:
          addEventHandler(
            typedAction.payload.eventType,
            typedAction.payload.key,
            typedAction.payload.callback,
          );
          break;

        case WS_REMOVE_EVENT_HANDLER:
          removeEventHandler(
            typedAction.payload.eventType,
            typedAction.payload.key,
          );
          break;

        case WS_RECONNECT:
          reconnect(store.getState);
          break;

        default:
          // Listen for state changes that should trigger room status requests
          if (
            action.type === runtimeConfigActions.setWebsocketIsConnected.type
          ) {
            // When connection is established, request room status
            const isConnected = (action as AnyAction).payload;
            if (isConnected === true) {
              console.log(
                '[WebSocket Middleware] Connection established, requesting room status...',
              );
              scheduleRoomStatusRequest(store.dispatch, store.getState);
            }
          } else if (action.type === runtimeConfigActions.setRoomData.type) {
            // When room data (including clientId) becomes available, request room status if connected
            const state = store.getState() as LocalRootState;
            const roomData = (action as AnyAction).payload as
              | RoomData
              | undefined;
            if (
              state.runtimeConfig.websocket.isConnected &&
              roomData?.clientId
            ) {
              console.log(
                '[WebSocket Middleware] Room data received, requesting room status...',
              );
              scheduleRoomStatusRequest(store.dispatch, store.getState);
            }
          } else if (
            action.type === runtimeConfigActions.setCurrentRoomKey.type
          ) {
            // When room changes, request status for the new room
            const roomKey = (action as AnyAction).payload;
            if (roomKey) {
              console.log(
                '[WebSocket Middleware] Room changed to:',
                roomKey,
                ', requesting room status...',
              );
              scheduleRoomStatusRequest(store.dispatch, store.getState, roomKey);
            }
          } else if (action.type === touchPanelActions.setMcAppUrl.type) {
            // Device panel mode (Zoom Room or plain WebXPanel): the join token
            // lives in the MC app URL delivered via serial join 1. It may
            // arrive after the initial WS_CONNECT attempt, or be rotated while
            // already connected — (re)connect using the latest token in either
            // case.
            if (isDevicePanel()) {
              const mcAppUrl = (action as AnyAction).payload as
                | string
                | undefined;
              const joinToken = getTokenFromMcAppUrl(mcAppUrl);

              if (joinToken && joinToken !== state.token) {
                if (state.client) {
                  console.log(
                    '[WebSocket Middleware] Token rotated in mcAppUrl, reconnecting with new token...'
                  );
                  disconnect();
                } else {
                  console.log(
                    '[WebSocket Middleware] Token now available from mcAppUrl, connecting...'
                  );
                }

                // Clear any pending scheduled retry so we connect immediately
                // with the new token rather than waiting for it to elapse.
                stopReconnectionLoop();
                state.waitingToReconnect = false;
                state.token = joinToken;
                await connect(store.dispatch, store.getState);
              }
            }
          }
          break;
      }
    })().catch((err) => {
      console.error('WebSocket middleware: Error handling action', err);
    });

    return result;
  };
};
