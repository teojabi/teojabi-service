import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

const MAX_ACTIVE_KEYS = 10;

function hashKey(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class ApiKeysService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string) {
    const keys = await this.prisma.$queryRaw<any[]>`
      SELECT id::text AS id, key_prefix AS "keyPrefix", label, tier, status,
             last_used_at AS "lastUsedAt", created_at AS "createdAt", revoked_at AS "revokedAt"
      FROM public.api_key
      WHERE user_id = ${userId}
      ORDER BY created_at DESC
    `;
    return { keys };
  }

  async create(userId: string, label?: string) {
    const cleanLabel = String(label ?? '').trim().slice(0, 60) || '에이전트 API 키';
    const counts = await this.prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT count(*) AS total FROM public.api_key WHERE user_id = ${userId} AND status = 'active'
    `;
    if (Number(counts[0]?.total ?? 0) >= MAX_ACTIVE_KEYS) {
      throw new BadRequestException('활성 API 키는 최대 10개까지 발급할 수 있습니다.');
    }
    const id = randomUUID();
    const prefix = `tj_live_${randomBytes(4).toString('hex')}`;
    const key = `${prefix}_${randomBytes(24).toString('base64url')}`;
    await this.prisma.$executeRaw`
      INSERT INTO public.api_key (id, user_id, key_prefix, key_hash, label, tier)
      VALUES (${id}::uuid, ${userId}, ${prefix}, ${hashKey(key)}, ${cleanLabel}, 'free')
    `;
    return {
      id,
      key,
      keyPrefix: prefix,
      label: cleanLabel,
      tier: 'free',
      createdAt: new Date().toISOString(),
      notice: '이 키는 지금 한 번만 표시됩니다. 안전한 곳에 보관하세요.',
    };
  }

  async revoke(userId: string, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      throw new BadRequestException('API 키 ID가 올바르지 않습니다.');
    }
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE public.api_key
      SET status = 'revoked', revoked_at = now()
      WHERE id = ${id}::uuid AND user_id = ${userId} AND status = 'active'
      RETURNING id::text AS id
    `;
    if (!rows.length) {
      throw new NotFoundException('API 키를 찾을 수 없습니다.');
    }
    return { revoked: true, id: rows[0].id };
  }
}
