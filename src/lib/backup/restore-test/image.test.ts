import { describe, expect, test } from 'bun:test';
import { detectDumpImage, isValidRestoreTestImage } from './image';

describe('isValidRestoreTestImage', () => {
  test('accepts normal references, registries with ports, tags and digests', () => {
    for (const image of [
      'postgres:16',
      'postgres',
      'mysql:8.0',
      'mariadb:11.4',
      'docker.io/library/postgres:16.4',
      'ghcr.io/org/postgis:16-3.4',
      'localhost:5000/pgvector/pgvector:pg16',
      'postgis/postgis@sha256:' + 'a'.repeat(64),
      'registry.example.com:443/team/db:16@sha256:' + '0'.repeat(64),
    ]) {
      expect(isValidRestoreTestImage(image)).toBe(true);
    }
  });

  test('rejects shell/injection hazards, options and traversal', () => {
    for (const image of [
      '',
      '   ',
      '--privileged',
      'postgres:16; rm -rf /',
      'postgres:16$(id)',
      'postgres:16`id`',
      'postgres 16',
      '../postgres:16',
      'org/../postgres:16',
      'postgres:',
      'postgres:' + 'a'.repeat(129),
      'x'.repeat(513),
    ]) {
      expect(isValidRestoreTestImage(image)).toBe(false);
    }
  });
});

describe('detectDumpImage', () => {
  test('postgres dump header gives postgres:<major>', () => {
    const dump = `--\n-- PostgreSQL database dump\n--\n-- Dumped from database version 16.4 (Debian 16.4-1.pgdg120+1)\n-- Dumped by pg_dump version 17.0\n`;
    expect(detectDumpImage(dump)).toEqual({
      engine: 'postgres',
      image: 'postgres:16',
      major: 16,
      minor: 4,
    });
  });

  test('mysql/mariadb server version gives mysql:<major.minor> or mariadb:<major.minor>', () => {
    expect(
      detectDumpImage('-- Server version\t8.0.36\nCREATE TABLE t (id int);\n')
    ).toEqual({
      engine: 'mysql',
      image: 'mysql:8.0',
      major: 8,
      minor: 0,
    });
    expect(
      detectDumpImage(
        '-- Server version\t10.11.6-MariaDB-1:10.11.6+maria~ubu2204\n'
      )
    ).toEqual({
      engine: 'mariadb',
      image: 'mariadb:10.11',
      major: 10,
      minor: 11,
    });
    expect(
      detectDumpImage('-- Server version\t11.4.2\n', 'mariadb')
    ).toEqual({
      engine: 'mariadb',
      image: 'mariadb:11.4',
      major: 11,
      minor: 4,
    });
  });

  test('returns null for an unrecognized or corrupt header', () => {
    expect(detectDumpImage('')).toBeNull();
    expect(detectDumpImage('not a sql dump')).toBeNull();
    expect(detectDumpImage('-- Server version garbage')).toBeNull();
  });
});
