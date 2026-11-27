import { MatchWorkspace } from '@/features/match/workspace';

export default function Page() {
  const workbenchUrl = process.env.WORKBENCH_URL ?? 'http://127.0.0.1:12117/';
  return <MatchWorkspace workbenchUrl={workbenchUrl} />;
}
