import { useEffect } from 'react';
import { holdReloadNotice } from '../product/staleTab';

/** Keeps the "reload" notice away while `held` is true. */
export const useReloadHold = (held: boolean): void => { useEffect(() => held ? holdReloadNotice() : undefined, [held]); };
