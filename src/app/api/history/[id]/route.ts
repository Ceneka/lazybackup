import { deleteHistoryEntry, HistoryNotFoundError } from '@/lib/backup/delete-history';
import { loadHistoryDetail } from '@/lib/backup/history-detail';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/history/[id] - Get a specific backup history entry
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const payload = await loadHistoryDetail(id);
    if (!payload) {
      return NextResponse.json(
        { error: 'Backup history entry not found' },
        { status: 404 }
      );
    }
    return NextResponse.json(payload);
  } catch (error) {
    console.error('Error fetching backup history entry:', error);
    return NextResponse.json(
      { error: 'Failed to fetch backup history entry' },
      { status: 500 }
    );
  }
}

// DELETE /api/history/[id] - Delete a specific backup history entry
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const result = await deleteHistoryEntry(id);
    return NextResponse.json({ message: result.message });
  } catch (error) {
    console.error('Error deleting backup history entry:', error);
    if (error instanceof HistoryNotFoundError) {
      return NextResponse.json(
        { error: 'Backup history entry not found' },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: 'Failed to delete backup history entry' },
      { status: 500 }
    );
  }
}
