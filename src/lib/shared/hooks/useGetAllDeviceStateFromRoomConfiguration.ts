import { useEffect, useMemo, useRef } from 'react';
import { useRuntimeInfo } from '../../store/runtimeConfig/runtime.hooks';
import { RoomConfiguration } from '../../types/state/state';
import { isEssentialsV3 } from '../../utils/essentialsVersion';
import { useWebsocketContext } from '../../utils/useWebsocketContext';

/**
 * This hook will gather up all the keys for devices in the room and request the
 * initial state for all of them. Essentials 3.x processors get one
 * `/system/batchDeviceFullStatus` message; older processors don't handle that
 * message, so they get one `/device/<key>/fullStatus` message per device.
 * The choice is made once, when the request is sent: pass a `config` from the
 * rooms store, which is only filled after the processor's version is known.
 *
 * @param config - Room configuration containing device keys
 * @param requestStatus - Whether to request device status (default: true)
 * @returns Set of device keys found in the configuration
 */
export const useGetAllDeviceStateFromRoomConfiguration = (
  {
    config,
  }: {
    config: RoomConfiguration | undefined;
  },
  requestStatus: boolean = true,
) => {
  const { sendMessage } = useWebsocketContext();
  const essentialsVersion = useRuntimeInfo()?.essentialsVersion;
  const hasRequestedRef = useRef(false);

  // Step 1: Memoize the collection of device keys (pure computation)
  const deviceKeysSet = useMemo(() => {
    if (!config) {
      return undefined;
    }

    const keys: Set<string> = new Set<string>();

    if (config.destinations) {
      Object.values(config.destinations).forEach((d) => {
        keys.add(d);
      });
    }

    if (config.destinationList) {
      Object.values(config.destinationList).forEach((dli) => {
        keys.add(dli.sinkKey);
      });
    }

    if (config.audioControlPointList) {
      Object.values(config.audioControlPointList?.levelControls).forEach(
        (lcl) => {
          // if the level control has an item key, combine it with the parent device key
          if (lcl.itemKey) {
            keys.add(lcl.parentDeviceKey + '--' + lcl.itemKey);
          } else {
            keys.add(lcl.parentDeviceKey);
          }
        },
      );
    }

    config.touchpanelKeys?.forEach((d) => {
      keys.add(d);
    });

    config.environmentalDevices?.forEach((d) => {
      if (d.deviceKey) keys.add(d.deviceKey);
    });

    config.accessoryDeviceKeys?.forEach((d) => {
      keys.add(d);
    });

    if (config.audioCodecKey) {
      keys.add(config.audioCodecKey);
    }

    if (config.videoCodecKey) {
      keys.add(config.videoCodecKey);
    }

    if (config.matrixRoutingKey) {
      keys.add(config.matrixRoutingKey);
    }

    if (config.roomCombinerKey) {
      keys.add(config.roomCombinerKey);
    }

    if (config.endpointKeys) {
      config.endpointKeys.forEach((ek) => {
        keys.add(ek);
      });
    }

    if (config.sourceList) {
      for (const value of Object.values(config.sourceList)) {
        // if the source has a source key, add it to the list of device keys
        if (value.sourceKey && value.sourceKey !== '$off')
          keys.add(value.sourceKey);
      }
    }

    return keys;
  }, [config]);

  // Step 2: Send a single batch request for all device states
  useEffect(() => {
    if (
      !requestStatus ||
      !deviceKeysSet ||
      deviceKeysSet.size === 0 ||
      hasRequestedRef.current
    ) {
      return;
    }

    const deviceKeys = Array.from(deviceKeysSet);

    if (isEssentialsV3(essentialsVersion)) {
      console.log('requesting batch state for deviceKeys:', deviceKeys);
      sendMessage('/system/batchDeviceFullStatus', { deviceKeys });
    } else {
      // Essentials 2.x and earlier have no batch handler
      console.log('requesting state for deviceKeys:', deviceKeys);
      deviceKeys.forEach((dk) => {
        sendMessage(`/device/${dk}/fullStatus`, { deviceKey: dk });
      });
    }

    hasRequestedRef.current = true;
  }, [deviceKeysSet, requestStatus, sendMessage, essentialsVersion]);

  return deviceKeysSet;
};
