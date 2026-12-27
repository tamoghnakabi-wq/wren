'use client';

import { useParams, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { SessionView } from '@/components/app/session-view';
import { SessionSkeleton } from '@/components/app/task-skeleton';

export default function SessionPage() {
  return (
    <Suspense fallback={<SessionSkeleton />}>
      <Page />
    </Suspense>
  );
}

function Page() {
  const { id } = useParams<{ id: string }>();
  // Opened from search at one message (`?at=<seq>`).
  const at = Number(useSearchParams().get('at'));
  return <SessionView id={id} at={Number.isSafeInteger(at) && at > 0 ? at : null} />;
}
