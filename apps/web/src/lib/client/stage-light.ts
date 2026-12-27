'use client';

import { useEffect } from 'react';
import { AGENT_COLORS } from '@/components/agent-avatar';

/**
 * The soft light behind the sidebar's glass takes the colour of the agent the page is about (globals.css reads
 * --agent-light). The last page to ask has it; without one it is plain white light.
 */
export function useStageLight(color: string | undefined) {
  useEffect(() => {
    const c = color && AGENT_COLORS[color]?.ring;
    if (!c) return;
    const root = document.documentElement;
    root.style.setProperty('--agent-light', c);
    return () => {
      if (root.style.getPropertyValue('--agent-light') === c) root.style.removeProperty('--agent-light');
    };
  }, [color]);
}
