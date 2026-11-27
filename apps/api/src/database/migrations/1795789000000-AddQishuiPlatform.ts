import { MigrationInterface, QueryRunner } from 'typeorm';

const previousPlatforms = "'netease', 'qq', 'kugou', 'kuwo', 'apple'";
const qishuiPlatforms = `${previousPlatforms}, 'qishui'`;

const platformColumns = [
  ['import_jobs', 'platform', 'NULL'],
  ['import_jobs', 'target_platform', 'NULL'],
  ['playlists', 'source_platform', 'NULL'],
  ['playlist_items', 'source_platform', 'NULL'],
  ['track_matches', 'platform', 'NOT NULL'],
  ['track_aliases', 'platform', 'NOT NULL'],
  ['platform_credentials', 'platform', 'NOT NULL'],
] as const;

export class AddQishuiPlatform1795789000000 implements MigrationInterface {
  name = 'AddQishuiPlatform1795789000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column, nullability] of platformColumns) {
      await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY \`${column}\` enum (${qishuiPlatforms}) ${nullability}`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of platformColumns) {
      const rows = await queryRunner.query(`SELECT 1 FROM \`${table}\` WHERE \`${column}\` = 'qishui' LIMIT 1`);
      if (rows.length) throw new Error('Cannot remove the qishui platform while Qishui data exists.');
    }
    for (const [table, column, nullability] of platformColumns) {
      await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY \`${column}\` enum (${previousPlatforms}) ${nullability}`);
    }
  }
}
