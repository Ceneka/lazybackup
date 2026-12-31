import { listLocalDockerContainers } from '@/lib/docker/containers';
import { DockerUnavailableError } from '@/lib/docker/volumes';
import {
  createLocalDockerRunner,
  listRunningContainersUsingVolume,
} from '@/lib/docker/stop-containers';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/docker/containers — running containers on this host
export async function GET(request: NextRequest) {
  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }

    const volume = request.nextUrl.searchParams.get('volume')?.trim() || '';
    const containers = await listLocalDockerContainers();
    if (!volume) {
      return NextResponse.json({ containers });
    }
    const volumeContainers = await listRunningContainersUsingVolume(
      createLocalDockerRunner(),
      volume,
      'this host'
    );
    return NextResponse.json({ containers, volumeContainers });
  } catch (error) {
    console.error('Failed to list local Docker containers:', error);
    if (error instanceof DockerUnavailableError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 400 }
      );
    }
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Failed to list Docker containers',
      },
      { status: 400 }
    );
  }
}
