import { Card, CardTitle } from '../components/primitives';

export function Stopped() {
  return (
    <Card labelledBy="stopped-title" className="text-center">
      <CardTitle id="stopped-title">Stopped</CardTitle>
      <p role="status" className="mt-3">
        LazyBro stopped. Open it again from the app to restart.
      </p>
    </Card>
  );
}
