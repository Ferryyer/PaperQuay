import { useEffect, useLayoutEffect } from 'react';

// Browser workers must see cancellations before a pending submission resumes.
// The headless batch harness renders without a DOM or a layout phase.
export const useBrowserLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect;
