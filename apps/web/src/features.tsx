import { createContext, useContext } from 'react';
import type { Features } from './editors';

const Ctx = createContext<Features>({});
export const FeaturesProvider = Ctx.Provider;
/** Capabilities the server switched on (e.g. the office editor). Empty until /api/me answers. */
export const useFeatures = () => useContext(Ctx);
