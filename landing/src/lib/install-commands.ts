/**
 * Install commands shown on the landing and in blog posts. Keep a single
 * source so every copy-paste path binds to loopback, persists backups in the
 * mounted folder (BACKUP_STORAGE_PATH=/backups) and avoids mounting ~/.ssh.
 * Mirrors the README quick start.
 */
export const DOCKER_IMAGE = "ghcr.io/ceneka/lazybackup:latest";

export const dockerRunCommand = `docker run -d \\
  --name lazybackup \\
  --restart unless-stopped \\
  -p 127.0.0.1:3000:3000 \\
  -v lazybackup_data:/app/data \\
  -v ./backups:/backups \\
  -e DATABASE_URL=file:/app/data/data.db \\
  -e BACKUP_STORAGE_PATH=/backups \\
  ${DOCKER_IMAGE}`;

export const composeCommand = `cat > docker-compose.yml <<'EOF'
services:
  lazybackup:
    image: ${DOCKER_IMAGE}
    container_name: lazybackup
    restart: unless-stopped
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      DATABASE_URL: file:/app/data/data.db
      BACKUP_STORAGE_PATH: /backups
    volumes:
      - lazybackup_data:/app/data
      - ./backups:/backups

volumes:
  lazybackup_data:
EOF
docker compose up -d`;
