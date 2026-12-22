import { z } from 'zod';

export const AdminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type AdminLoginDTO = z.infer<typeof AdminLoginSchema>;

export const AdminAuthResponseSchema = z.object({
  access_token: z.string(),
  expires_in: z.string(),
});

export const AdminChangePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8, 'New password must be at least 8 characters'),
});
export type AdminChangePasswordDTO = z.infer<typeof AdminChangePasswordSchema>;

export const AdminMeResponseSchema = z.object({
  id: z.number(),
  email: z.string(),
});

export const AdminDateRangeSchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
export type AdminDateRangeDTO = z.infer<typeof AdminDateRangeSchema>;

export const AdminOverviewResponseSchema = z.object({
  snapshot_at: z.string().datetime(),
  transactions: z.object({
    total_count: z.number(),
    total_count_30d: z.number(),
    failed_ingestion_count: z.number(),
    unverified_count: z.number(),
  }),
  parser_30d: z.object({
    auto_saved: z.number(),
    needs_review: z.number(),
    auto_save_rate_pct: z.number().nullable(),
    emails_unparsed: z.number(),
    emails_unknown_sender: z.number(),
  }),
  users: z.object({
    total: z.number(),
    active_30d: z.number(),
    plan_free: z.number(),
    plan_pro: z.number(),
    plan_premium: z.number(),
    onboarding_complete: z.number(),
    email_connected: z.number(),
  }),
  ingestion: z.object({
    connections_active: z.number(),
    connections_stale: z.number(),
    connections_need_reconnect: z.number(),
    last_email_at: z.string().datetime().nullable(),
    emails_processed_30d: z.number(),
    emails_failed_30d: z.number(),
    avg_parse_time_ms: z.number().nullable(),
  }),
  ai_cost: z.object({
    estimated_cost_today_usd: z.number(),
    estimated_cost_30d_usd: z.number(),
    total_tokens_30d: z.number(),
    cost_per_transaction_30d: z.number(),
  }),
});
export type AdminOverviewResponseDTO = z.infer<typeof AdminOverviewResponseSchema>;

export const IngestionHealthResponseSchema = z.object({
  connections: z.object({
    total: z.number(),
    active: z.number(),
    stale: z.number(),
    revoked: z.number(),
    expired: z.number(),
    push_watching: z.number(),
    no_tracked_senders: z.number(),
    last_email_at: z.string().datetime().nullable(),
    stale_list: z.array(z.object({
      connection_id: z.number(),
      gmail_address: z.string(),
      last_synced_at: z.string().nullable(),
      status: z.string(),
    })),
  }),
  pipeline_30d: z.object({
    emails_processed: z.number(),
    emails_failed: z.number(),
    failure_rate_pct: z.number(),
    non_transaction_classified: z.number(),
    avg_parse_time_ms: z.number().nullable(),
  }),
  outcomes_30d: z.object({
    parsed: z.number(),
    non_transaction: z.number(),
    failed: z.number(),
    unparsed: z.number(),
    unknown_sender: z.number(),
  }),
  review_reasons_30d: z.array(z.object({ reason: z.string(), count: z.number() })),
});
export type IngestionHealthResponseDTO = z.infer<typeof IngestionHealthResponseSchema>;

export const IngestionTimelineResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  buckets: z.array(z.object({
    date: z.string(),
    parsed: z.number(),
    failed: z.number(),
    unparsed: z.number(),
    unknown_sender: z.number(),
    auto_saved: z.number(),
    needs_review: z.number(),
  })),
});
export type IngestionTimelineResponseDTO = z.infer<typeof IngestionTimelineResponseSchema>;

export const TransactionVolumeResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  totals: z.object({
    count: z.number(),
    debit_count: z.number(),
    credit_count: z.number(),
    total_debit_ref: z.number(),
    total_credit_ref: z.number(),
  }),
  by_bank: z.array(z.object({
    bank_name: z.string(),
    count: z.number(),
    total_ref: z.number(),
    pct_of_total: z.number(),
  })),
  by_currency: z.array(z.object({
    currency: z.string(),
    count: z.number(),
    total_native: z.number(),
    total_ref: z.number(),
  })),
  by_category: z.array(z.object({
    category: z.string(),
    count: z.number(),
    total_ref: z.number(),
    pct_of_total: z.number(),
  })),
});
export type TransactionVolumeResponseDTO = z.infer<typeof TransactionVolumeResponseSchema>;

export const UserStatsResponseSchema = z.object({
  total_users: z.number(),
  new_users_30d: z.number(),
  active_30d: z.number(),
  onboarding_funnel: z.object({
    signed_up: z.number(),
    email_connected: z.number(),
    onboarding_complete: z.number(),
    first_transaction_parsed: z.number(),
  }),
  by_plan: z.object({
    free: z.number(),
    pro: z.number(),
    premium: z.number(),
  }),
  retention: z.object({
    users_with_tx_last_7d: z.number(),
    users_with_tx_last_30d: z.number(),
  }),
});
export type UserStatsResponseDTO = z.infer<typeof UserStatsResponseSchema>;

export const AiUsageResponseSchema = z.object({
  from: z.string(),
  to: z.string(),
  totals: z.object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    total_tokens: z.number(),
    estimated_cost_usd: z.number(),
    call_count: z.number(),
  }),
  by_operation: z.array(z.object({
    operation: z.string(),
    call_count: z.number(),
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    total_tokens: z.number(),
    estimated_cost_usd: z.number(),
    pct_of_total_cost: z.number(),
  })),
  trend: z.array(z.object({
    date: z.string(),
    total_tokens: z.number(),
    estimated_cost_usd: z.number(),
    call_count: z.number(),
  })),
  cost_per_transaction_30d: z.number(),
  cost_per_transaction_trend: z.array(z.object({
    date: z.string(),
    cost_per_tx: z.number(),
  })),
});
export type AiUsageResponseDTO = z.infer<typeof AiUsageResponseSchema>;
