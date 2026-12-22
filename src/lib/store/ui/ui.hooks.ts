import { useAppSelector } from '../hooks';
import {
  selectConnectionStage,
  selectCurrentPopoverIdForGroup,
  selectError,
  selectIsSyncStateValuePresent,
  selectModalVisibility,
  selectShowPopoverById,
  selectShowReconnect,
  selectTheme,
} from './ui.selectors';

export const useShowShutdownModal = () =>
  useAppSelector(selectModalVisibility('showShutdownModal'));

export const useShowIncomingCallModal = () =>
  useAppSelector(selectModalVisibility('showIncomingCallModal'));

export const useShowModal = (modalType: string) =>
  useAppSelector(selectModalVisibility(modalType));

export const useGetCurrentPopoverIdForGroup = (popoverGroup: string) =>
  useAppSelector(selectCurrentPopoverIdForGroup(popoverGroup));

export const useShowPopoverById = (popoverGroup: string, popoverId: string) =>
  useAppSelector(selectShowPopoverById(popoverGroup, popoverId));

export const useError = () => useAppSelector(selectError);

export const useConnectionStage = () => useAppSelector(selectConnectionStage);

export const useShowReconnect = () => useAppSelector(selectShowReconnect);

export const useTheme = () => useAppSelector(selectTheme);

export const useIsSyncStateValuePresent = (value: string) =>
  useAppSelector(selectIsSyncStateValuePresent(value));

export const useIsInitialSyncComplete = () =>
  useAppSelector(selectIsSyncStateValuePresent('initialSyncComplete'));
