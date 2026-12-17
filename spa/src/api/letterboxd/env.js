import { Capacitor } from '@capacitor/core';

export const LETTERBOXD_BROWSE = true;
export const LETTERBOXD_LIVE = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
