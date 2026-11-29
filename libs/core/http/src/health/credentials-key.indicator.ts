import { Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common'
import { HealthIndicatorService, type HealthIndicatorResult } from '@nestjs/terminus'
import type { Gauge } from '@prometheus-io/client'
import type { Redis } from 'ioredis'

import {
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_REDIS_KEY,
  CREDENTIALS_KEY_CHECK_TEXT,
  CREDENTIALS_KEY_MISMATCH_MESSAGE,
  CREDENTIALS_KEY_ROLLED_BACK_MESSAGE,
  CREDENTIALS_KEY_ROTATED_MESSAGE,
  CREDENTIALS_KEY_UNVERIFIED_MESSAGE,
  CredentialCipher,
  credentialsKeyBeforeRedisKey,
  credentialsKeyDecision,
  CredentialsKeyVerdicts,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY,
  type CredentialsKeyDecision,
  type CredentialsKeyVerdict
} from '@platform/core/crypto'
import { MetricNames } from '@platform/core/metrics'
import { InjectMetric } from '@platform/core/metrics-module'
import { REDIS_CLIENT } from '@platform/core/redis'

// How soon a check that could not read its memory is tried again when the readiness is asked
const RETRY_UNVERIFIED_MS = 10_000

// The start check of the key of the credentials. At start the process compares a fingerprint of its key with the one the platform remembered at the
// last start (in Redis, with no expiry): a key that is not the one that sealed the credentials would make every connection of every store open to
// nothing, with an error to every store, and nothing said at the cause. The check never stops the process (a restart loop helps nobody) but a
// different key turns the readiness RED, so a rolling deploy keeps the replicas that have the right key and the new ones never take traffic.
// Two fingerprints are remembered: the key in use and the one before the last rotation, so that a rotation rolled back (or a replica of the old
// configuration that starts during it) is not shut out of the traffic.
// What it does not see: a platform whose memory was lost (Redis emptied or evicted) takes the key it has as the right one, and the first start ever has
// nothing to compare with. It is a brake against a changed key, not a proof of the key.
@Injectable()
export class CredentialsKeyIndicator implements OnApplicationBootstrap {
  private readonly logger = new Logger(CredentialsKeyIndicator.name)
  private readonly redisKey: string
  private verdict: CredentialsKeyVerdict = CredentialsKeyVerdicts.UNVERIFIED
  private checkedAt = 0

  constructor(
    private readonly cipher: CredentialCipher,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly indicators: HealthIndicatorService,
    @InjectMetric(MetricNames.PLATFORM_CREDENTIALS_KEY_OK) private readonly gauge: Gauge<string>,
    // A test gives it a key of its own, so that it does not share the memory of other processes
    @Optional()
    @Inject(CREDENTIALS_KEY_CHECK_REDIS_KEY)
    redisKey: string = DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY
  ) {
    this.redisKey = redisKey
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.check()
  }

  // Reads what is remembered, decides, remembers what the decision says, and sets the gauge. Public so that a test can run it again
  async check(): Promise<CredentialsKeyVerdict> {
    this.checkedAt = Date.now()
    const current = this.cipher.fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)
    const previous = this.cipher.previousFingerprint(
      CREDENTIALS_KEY_CHECK_LABEL,
      CREDENTIALS_KEY_CHECK_TEXT
    )
    const beforeKey = credentialsKeyBeforeRedisKey(this.redisKey)
    try {
      let decision = await this.decide(current, previous, beforeKey)
      if (decision.verdict === CredentialsKeyVerdicts.FIRST_SEEN) {
        // The first replica to write wins. One that loses reads again what the winner wrote: two replicas with different keys that start together must
        // not both take the memory for empty
        const won = await this.redis.set(this.redisKey, current, 'NX')
        if (won === null) decision = await this.decide(current, previous, beforeKey)
      } else if (decision.remember !== undefined) {
        await this.redis.set(this.redisKey, decision.remember.current)
        if (decision.remember.before !== undefined) {
          await this.redis.set(beforeKey, decision.remember.before)
        }
      }
      this.verdict = decision.verdict
    } catch {
      // Not a verdict about the key: Redis has its own readiness
      this.verdict = CredentialsKeyVerdicts.UNVERIFIED
    }
    this.gauge.set(this.verdict === CredentialsKeyVerdicts.MISMATCH ? 0 : 1)
    if (this.verdict === CredentialsKeyVerdicts.MISMATCH) {
      this.logger.error(CREDENTIALS_KEY_MISMATCH_MESSAGE)
    } else if (this.verdict === CredentialsKeyVerdicts.UNVERIFIED) {
      this.logger.warn(CREDENTIALS_KEY_UNVERIFIED_MESSAGE)
    } else if (this.verdict === CredentialsKeyVerdicts.ROTATED) {
      this.logger.log(CREDENTIALS_KEY_ROTATED_MESSAGE)
    } else if (this.verdict === CredentialsKeyVerdicts.ROLLED_BACK) {
      this.logger.warn(CREDENTIALS_KEY_ROLLED_BACK_MESSAGE)
    }
    return this.verdict
  }

  private async decide(
    current: string,
    previous: string | undefined,
    beforeKey: string
  ): Promise<CredentialsKeyDecision> {
    const [remembered, rememberedBefore] = await Promise.all([
      this.redis.get(this.redisKey),
      this.redis.get(beforeKey)
    ])
    return credentialsKeyDecision({
      remembered,
      rememberedBefore,
      current,
      ...(previous === undefined ? {} : { previous })
    })
  }

  // Red only for a key that is a different one. A check that could not read its memory (Redis was slow at start) is tried again, at most every ten
  // seconds, when the readiness is asked: a wrong key must not go unseen for the life of the process because Redis was late once
  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    if (
      this.verdict === CredentialsKeyVerdicts.UNVERIFIED &&
      Date.now() - this.checkedAt >= RETRY_UNVERIFIED_MS
    ) {
      await this.check()
    }
    const session = this.indicators.check(key)
    return this.verdict === CredentialsKeyVerdicts.MISMATCH
      ? session.down({ credentialsKey: CredentialsKeyVerdicts.MISMATCH })
      : session.up()
  }
}
