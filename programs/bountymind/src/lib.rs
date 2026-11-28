//! BountyMind milestone escrow (Anchor 0.29, Solana Playground compatible).
//!
//! "The agreement is the escrow": the client deposits the full agreed amount into a vault
//! controlled by a per-agreement Escrow PDA. The SHA-256 hash of the canonical agreement
//! document and the financial terms (parties, mint, amounts, deadlines, time windows) are
//! stored on-chain. The program does NOT read or hash the off-chain document; it enforces
//! the stored terms. Funds move only through the rules below.
//!
//! Milestone lifecycle:
//!   Pending --submit--> Submitted --approve / claim_after_timeout--> Paid
//!   Submitted --reject (1st)--> Pending (deadline extended if needed)
//!   Submitted --reject (2nd)--> Disputed (frozen; no unilateral exit in this MVP)
//!   Pending --reclaim_expired (after deadline + grace)--> Refunded
//!
//! Time boundaries (unix seconds, on-chain Clock):
//!   review_end   = submitted_at + review_window_secs
//!   reject       allowed while now <= review_end
//!   claim        allowed when  now >  review_end
//!   reclaim      allowed when  now >  deadline + grace_period_secs

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

// Playground rewrites this on the first build.
declare_id!("12peaNzvgTjhFAU3uTqR7RQBXiGhS8bhLh3zbxjcLCac");

/// The Devnet test token (6 decimals, NOT real USDC).
/// REPLACE before building with the mint created for the demo
/// (see programs/bountymind/README.md). The placeholder makes every
/// create_and_fund fail, which is the safe default.
pub const ALLOWED_MINT: Pubkey = anchor_lang::solana_program::pubkey!("H7b6EsPkvpuq6AUgvBv8n6R5VX54UrDmXqeaFqeky7MC");

pub const ESCROW_SEED: &[u8] = b"escrow";
pub const MAX_MILESTONES: usize = 5;
pub const MAX_CRITERIA_PER_MILESTONE: u8 = 10;
pub const TOKEN_DECIMALS: u8 = 6;
pub const MIN_WINDOW_SECS: i64 = 60;
pub const MAX_WINDOW_SECS: i64 = 30 * 24 * 60 * 60;
/// Deadlines further out than this are refused so deadline + grace can never overflow.
pub const MAX_DEADLINE_HORIZON_SECS: i64 = 5 * 365 * 24 * 60 * 60;

#[program]
pub mod bountymind {
    use super::*;

    /// Client creates the escrow for an agreed document version and deposits the full total.
    pub fn create_and_fund(ctx: Context<CreateAndFund>, args: CreateArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let client_key = ctx.accounts.client.key();

        require_keys_neq!(args.freelancer, client_key, BountyError::SameParty);
        require_keys_neq!(args.freelancer, Pubkey::default(), BountyError::InvalidFreelancer);
        require!(args.agreement_hash != [0u8; 32], BountyError::InvalidHash);
        require!(args.version >= 1, BountyError::InvalidVersion);
        validate_window(args.review_window_secs)?;
        validate_window(args.grace_period_secs)?;
        validate_window(args.revision_extension_secs)?;

        let count = args.milestones.len();
        require!(count >= 1 && count <= MAX_MILESTONES, BountyError::InvalidMilestoneCount);

        let max_deadline = now.checked_add(MAX_DEADLINE_HORIZON_SECS).ok_or(BountyError::Overflow)?;
        let mut milestones = [Milestone::default(); MAX_MILESTONES];
        let mut sum: u64 = 0;
        for (i, input) in args.milestones.iter().enumerate() {
            require!(input.amount > 0, BountyError::ZeroAmount);
            require!(input.deadline > now, BountyError::DeadlineInPast);
            require!(input.deadline <= max_deadline, BountyError::DeadlineTooFar);
            require!(
                input.criteria_count >= 1 && input.criteria_count <= MAX_CRITERIA_PER_MILESTONE,
                BountyError::InvalidCriteriaCount
            );
            sum = sum.checked_add(input.amount).ok_or(BountyError::Overflow)?;
            milestones[i] = Milestone {
                amount: input.amount,
                deadline: input.deadline,
                status: MilestoneStatus::Pending,
                criteria_count: input.criteria_count,
                ..Milestone::default()
            };
        }
        require!(sum == args.total_amount, BountyError::AmountMismatch);

        let escrow = &mut ctx.accounts.escrow;
        escrow.client = client_key;
        escrow.freelancer = args.freelancer;
        escrow.mint = ctx.accounts.mint.key();
        escrow.agreement_id = args.agreement_id;
        escrow.bump = ctx.bumps.escrow;
        escrow.status = EscrowStatus::AwaitingAcceptance;
        escrow.agreement_hash = args.agreement_hash;
        escrow.version = args.version;
        escrow.total_amount = args.total_amount;
        escrow.review_window_secs = args.review_window_secs;
        escrow.grace_period_secs = args.grace_period_secs;
        escrow.revision_extension_secs = args.revision_extension_secs;
        escrow.created_at = now;
        escrow.accepted_at = 0;
        escrow.milestone_count = count as u8;
        escrow.milestones = milestones;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.client_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.client.to_account_info(),
                },
            ),
            args.total_amount,
        )?;

        emit!(EscrowCreated {
            escrow: ctx.accounts.escrow.key(),
            client: client_key,
            freelancer: args.freelancer,
            mint: ctx.accounts.mint.key(),
            agreement_id: args.agreement_id,
            agreement_hash: args.agreement_hash,
            version: args.version,
            total_amount: args.total_amount,
            milestone_count: count as u8,
        });
        Ok(())
    }

    /// Freelancer accepts the exact agreement version and hash they reviewed.
    pub fn accept_agreement(
        ctx: Context<FreelancerAction>,
        expected_hash: [u8; 32],
        expected_version: u16,
    ) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.status == EscrowStatus::AwaitingAcceptance, BountyError::InvalidEscrowStatus);
        require!(escrow.agreement_hash == expected_hash, BountyError::HashMismatch);
        require!(escrow.version == expected_version, BountyError::VersionMismatch);

        let now = Clock::get()?.unix_timestamp;
        escrow.status = EscrowStatus::Active;
        escrow.accepted_at = now;

        emit!(AgreementAccepted {
            escrow: escrow.key(),
            freelancer: escrow.freelancer,
            agreement_hash: expected_hash,
            version: expected_version,
            accepted_at: now,
        });
        Ok(())
    }

    /// Before the freelancer accepts, the client may cancel for a full refund.
    pub fn cancel_before_accept(ctx: Context<ClientRefund>) -> Result<()> {
        let refund = {
            let escrow = &mut ctx.accounts.escrow;
            require!(escrow.status == EscrowStatus::AwaitingAcceptance, BountyError::InvalidEscrowStatus);
            let refund = unsettled_total(escrow)?;
            let count = escrow.milestone_count as usize;
            for m in escrow.milestones[..count].iter_mut() {
                m.status = MilestoneStatus::Refunded;
            }
            escrow.status = EscrowStatus::Cancelled;
            refund
        };

        pay_from_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.client_token,
            &ctx.accounts.escrow,
            refund,
        )?;

        emit!(EscrowCancelled { escrow: ctx.accounts.escrow.key(), refunded: refund });
        Ok(())
    }

    /// Freelancer submits evidence for a milestone. Late submission is allowed while the
    /// milestone is still Pending (i.e. until the client successfully reclaims it).
    pub fn submit_milestone(ctx: Context<FreelancerAction>, index: u8, submission_hash: [u8; 32]) -> Result<()> {
        require!(submission_hash != [0u8; 32], BountyError::InvalidHash);
        let now = Clock::get()?.unix_timestamp;
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.status == EscrowStatus::Active, BountyError::InvalidEscrowStatus);
        let m = milestone_mut(escrow, index)?;
        require!(m.status == MilestoneStatus::Pending, BountyError::InvalidMilestoneState);

        m.status = MilestoneStatus::Submitted;
        m.submitted_at = now;
        m.submission_hash = submission_hash;

        emit!(MilestoneSubmitted {
            escrow: escrow.key(),
            index,
            submission_hash,
            submitted_at: now,
        });
        Ok(())
    }

    /// Client approves a submitted milestone; its amount is paid to the freelancer.
    pub fn approve_milestone(ctx: Context<PayFreelancer>, index: u8) -> Result<()> {
        require_keys_eq!(ctx.accounts.signer.key(), ctx.accounts.escrow.client, BountyError::Unauthorized);
        let (amount, completed) = {
            let escrow = &mut ctx.accounts.escrow;
            require!(escrow.status == EscrowStatus::Active, BountyError::InvalidEscrowStatus);
            let m = milestone_mut(escrow, index)?;
            require!(m.status == MilestoneStatus::Submitted, BountyError::InvalidMilestoneState);
            m.status = MilestoneStatus::Paid;
            let amount = m.amount;
            (amount, maybe_complete(escrow))
        };

        pay_from_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.freelancer_token,
            &ctx.accounts.escrow,
            amount,
        )?;

        emit!(MilestoneApproved { escrow: ctx.accounts.escrow.key(), index, amount });
        emit_completed(&ctx.accounts.escrow, completed);
        Ok(())
    }

    /// Client rejects a submission within the review window, citing an unmet criterion.
    /// The full written explanation is stored off-chain; only its hash is stored here.
    pub fn reject_milestone(
        ctx: Context<ClientAction>,
        index: u8,
        criterion_index: u8,
        reason_hash: [u8; 32],
    ) -> Result<()> {
        require!(reason_hash != [0u8; 32], BountyError::InvalidHash);
        let now = Clock::get()?.unix_timestamp;
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.status == EscrowStatus::Active, BountyError::InvalidEscrowStatus);
        let review_window = escrow.review_window_secs;
        let revision_extension = escrow.revision_extension_secs;
        let m = milestone_mut(escrow, index)?;
        require!(m.status == MilestoneStatus::Submitted, BountyError::InvalidMilestoneState);
        // The cited criterion must exist in this milestone of the agreed document.
        require!(criterion_index < m.criteria_count, BountyError::InvalidCriterion);

        let review_end = m.submitted_at.checked_add(review_window).ok_or(BountyError::Overflow)?;
        require!(now <= review_end, BountyError::ReviewWindowClosed);

        m.rejection_count = m.rejection_count.checked_add(1).ok_or(BountyError::Overflow)?;
        m.rejected_criterion = criterion_index;
        m.rejection_reason_hash = reason_hash;

        let disputed = m.rejection_count >= 2;
        if disputed {
            m.status = MilestoneStatus::Disputed;
        } else {
            m.status = MilestoneStatus::Pending;
            // Guarantee the agreed revision period before the deadline can be used to reclaim.
            let min_deadline = now.checked_add(revision_extension).ok_or(BountyError::Overflow)?;
            if m.deadline < min_deadline {
                m.deadline = min_deadline;
            }
        }
        let rejection_count = m.rejection_count;
        let deadline = m.deadline;

        emit!(MilestoneRejected {
            escrow: escrow.key(),
            index,
            criterion_index,
            reason_hash,
            rejection_count,
            deadline,
            disputed,
        });
        Ok(())
    }

    /// If the client does not respond within the review window, the freelancer may claim.
    pub fn claim_after_timeout(ctx: Context<PayFreelancer>, index: u8) -> Result<()> {
        require_keys_eq!(ctx.accounts.signer.key(), ctx.accounts.escrow.freelancer, BountyError::Unauthorized);
        let now = Clock::get()?.unix_timestamp;
        let (amount, completed) = {
            let escrow = &mut ctx.accounts.escrow;
            require!(escrow.status == EscrowStatus::Active, BountyError::InvalidEscrowStatus);
            let review_window = escrow.review_window_secs;
            let m = milestone_mut(escrow, index)?;
            require!(m.status == MilestoneStatus::Submitted, BountyError::InvalidMilestoneState);
            let review_end = m.submitted_at.checked_add(review_window).ok_or(BountyError::Overflow)?;
            require!(now > review_end, BountyError::ReviewWindowOpen);
            m.status = MilestoneStatus::Paid;
            let amount = m.amount;
            (amount, maybe_complete(escrow))
        };

        pay_from_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.freelancer_token,
            &ctx.accounts.escrow,
            amount,
        )?;

        emit!(MilestoneClaimedAfterTimeout { escrow: ctx.accounts.escrow.key(), index, amount });
        emit_completed(&ctx.accounts.escrow, completed);
        Ok(())
    }

    /// Client reclaims a Pending (not submitted) milestone after its deadline + grace period.
    pub fn reclaim_expired(ctx: Context<ClientRefund>, index: u8) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let (amount, completed) = {
            let escrow = &mut ctx.accounts.escrow;
            require!(escrow.status == EscrowStatus::Active, BountyError::InvalidEscrowStatus);
            let grace = escrow.grace_period_secs;
            let m = milestone_mut(escrow, index)?;
            require!(m.status == MilestoneStatus::Pending, BountyError::InvalidMilestoneState);
            let reclaim_after = m.deadline.checked_add(grace).ok_or(BountyError::Overflow)?;
            require!(now > reclaim_after, BountyError::ReclaimTooEarly);
            m.status = MilestoneStatus::Refunded;
            let amount = m.amount;
            (amount, maybe_complete(escrow))
        };

        pay_from_vault(
            &ctx.accounts.token_program,
            &ctx.accounts.vault,
            &ctx.accounts.client_token,
            &ctx.accounts.escrow,
            amount,
        )?;

        emit!(MilestoneReclaimed { escrow: ctx.accounts.escrow.key(), index, amount });
        emit_completed(&ctx.accounts.escrow, completed);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn validate_window(secs: i64) -> Result<()> {
    require!(secs >= MIN_WINDOW_SECS && secs <= MAX_WINDOW_SECS, BountyError::InvalidWindow);
    Ok(())
}

fn milestone_mut(escrow: &mut Escrow, index: u8) -> Result<&mut Milestone> {
    require!(index < escrow.milestone_count, BountyError::InvalidMilestoneIndex);
    Ok(&mut escrow.milestones[index as usize])
}

/// Sum of milestones whose funds are still in the vault (Pending, Submitted, Disputed).
fn unsettled_total(escrow: &Escrow) -> Result<u64> {
    let count = escrow.milestone_count as usize;
    let mut total: u64 = 0;
    for m in escrow.milestones[..count].iter() {
        if !matches!(m.status, MilestoneStatus::Paid | MilestoneStatus::Refunded) {
            total = total.checked_add(m.amount).ok_or(BountyError::Overflow)?;
        }
    }
    Ok(total)
}

/// Marks the escrow Completed when every milestone is Paid or Refunded.
fn maybe_complete(escrow: &mut Escrow) -> bool {
    let count = escrow.milestone_count as usize;
    let done = escrow.milestones[..count]
        .iter()
        .all(|m| matches!(m.status, MilestoneStatus::Paid | MilestoneStatus::Refunded));
    if done {
        escrow.status = EscrowStatus::Completed;
    }
    done
}

fn emit_completed(escrow: &Account<Escrow>, completed: bool) {
    if completed {
        emit!(EscrowCompleted { escrow: escrow.key() });
    }
}

/// Transfers `amount` from the vault, signed by the Escrow PDA.
fn pay_from_vault<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    escrow: &Account<'info, Escrow>,
    amount: u64,
) -> Result<()> {
    require!(amount > 0, BountyError::ZeroAmount);
    require!(vault.amount >= amount, BountyError::VaultInsufficient);
    let bump = [escrow.bump];
    let seeds: &[&[u8]] = &[ESCROW_SEED, escrow.client.as_ref(), escrow.agreement_id.as_ref(), &bump];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Transfer {
                from: vault.to_account_info(),
                to: to.to_account_info(),
                authority: escrow.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(Accounts)]
#[instruction(args: CreateArgs)]
pub struct CreateAndFund<'info> {
    #[account(mut)]
    pub client: Signer<'info>,

    #[account(
        address = ALLOWED_MINT @ BountyError::InvalidMint,
        constraint = mint.decimals == TOKEN_DECIMALS @ BountyError::InvalidMint,
    )]
    pub mint: Account<'info, Mint>,

    #[account(
        init,
        payer = client,
        space = 8 + Escrow::INIT_SPACE,
        seeds = [ESCROW_SEED, client.key().as_ref(), args.agreement_id.as_ref()],
        bump,
    )]
    pub escrow: Account<'info, Escrow>,

    /// Vault: the associated token account of the Escrow PDA for the allowed mint.
    #[account(
        init,
        payer = client,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        token::authority = client,
    )]
    pub client_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// accept_agreement, submit_milestone (no token movement).
#[derive(Accounts)]
pub struct FreelancerAction<'info> {
    pub freelancer: Signer<'info>,

    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.client.as_ref(), escrow.agreement_id.as_ref()],
        bump = escrow.bump,
        has_one = freelancer @ BountyError::Unauthorized,
    )]
    pub escrow: Account<'info, Escrow>,
}

/// reject_milestone (no token movement).
#[derive(Accounts)]
pub struct ClientAction<'info> {
    pub client: Signer<'info>,

    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.client.as_ref(), escrow.agreement_id.as_ref()],
        bump = escrow.bump,
        has_one = client @ BountyError::Unauthorized,
    )]
    pub escrow: Account<'info, Escrow>,
}

/// cancel_before_accept, reclaim_expired: vault -> client.
#[derive(Accounts)]
pub struct ClientRefund<'info> {
    pub client: Signer<'info>,

    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.client.as_ref(), escrow.agreement_id.as_ref()],
        bump = escrow.bump,
        has_one = client @ BountyError::Unauthorized,
        has_one = mint @ BountyError::InvalidMint,
    )]
    pub escrow: Account<'info, Escrow>,

    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        constraint = client_token.owner == escrow.client @ BountyError::InvalidRecipient,
    )]
    pub client_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

/// approve_milestone (signer must be the client) and claim_after_timeout (signer must be the
/// freelancer): vault -> freelancer. The signer role is checked inside each instruction.
#[derive(Accounts)]
pub struct PayFreelancer<'info> {
    pub signer: Signer<'info>,

    #[account(
        mut,
        seeds = [ESCROW_SEED, escrow.client.as_ref(), escrow.agreement_id.as_ref()],
        bump = escrow.bump,
        has_one = mint @ BountyError::InvalidMint,
    )]
    pub escrow: Account<'info, Escrow>,

    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        token::mint = mint,
        constraint = freelancer_token.owner == escrow.freelancer @ BountyError::InvalidRecipient,
    )]
    pub freelancer_token: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Escrow {
    pub client: Pubkey,
    pub freelancer: Pubkey,
    pub mint: Pubkey,
    pub agreement_id: [u8; 16],
    pub bump: u8,
    pub status: EscrowStatus,
    pub agreement_hash: [u8; 32],
    pub version: u16,
    pub total_amount: u64,
    pub review_window_secs: i64,
    pub grace_period_secs: i64,
    pub revision_extension_secs: i64,
    pub created_at: i64,
    pub accepted_at: i64,
    pub milestone_count: u8,
    // Literal length (= MAX_MILESTONES) so the Anchor 0.29 IDL generator can parse it.
    pub milestones: [Milestone; 5],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Milestone {
    pub amount: u64,
    pub deadline: i64,
    pub status: MilestoneStatus,
    /// Number of acceptance criteria for this milestone in the agreed document.
    pub criteria_count: u8,
    pub submitted_at: i64,
    pub submission_hash: [u8; 32],
    pub rejection_count: u8,
    /// Index n of the rejected criterion "m{milestone}-c{n}" in the agreement document.
    pub rejected_criterion: u8,
    pub rejection_reason_hash: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum EscrowStatus {
    AwaitingAcceptance,
    Active,
    Completed,
    Cancelled,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum MilestoneStatus {
    Pending,
    Submitted,
    Paid,
    Refunded,
    Disputed,
}

// Manual Default impls (avoids relying on #[default] variant attributes inside derive macros).
impl Default for EscrowStatus {
    fn default() -> Self {
        EscrowStatus::AwaitingAcceptance
    }
}

impl Default for MilestoneStatus {
    fn default() -> Self {
        MilestoneStatus::Pending
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MilestoneInput {
    pub amount: u64,
    pub deadline: i64,
    pub criteria_count: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateArgs {
    pub agreement_id: [u8; 16],
    pub agreement_hash: [u8; 32],
    pub version: u16,
    pub freelancer: Pubkey,
    pub total_amount: u64,
    pub review_window_secs: i64,
    pub grace_period_secs: i64,
    pub revision_extension_secs: i64,
    pub milestones: Vec<MilestoneInput>,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[event]
pub struct EscrowCreated {
    pub escrow: Pubkey,
    pub client: Pubkey,
    pub freelancer: Pubkey,
    pub mint: Pubkey,
    pub agreement_id: [u8; 16],
    pub agreement_hash: [u8; 32],
    pub version: u16,
    pub total_amount: u64,
    pub milestone_count: u8,
}

#[event]
pub struct AgreementAccepted {
    pub escrow: Pubkey,
    pub freelancer: Pubkey,
    pub agreement_hash: [u8; 32],
    pub version: u16,
    pub accepted_at: i64,
}

#[event]
pub struct EscrowCancelled {
    pub escrow: Pubkey,
    pub refunded: u64,
}

#[event]
pub struct MilestoneSubmitted {
    pub escrow: Pubkey,
    pub index: u8,
    pub submission_hash: [u8; 32],
    pub submitted_at: i64,
}

#[event]
pub struct MilestoneApproved {
    pub escrow: Pubkey,
    pub index: u8,
    pub amount: u64,
}

#[event]
pub struct MilestoneRejected {
    pub escrow: Pubkey,
    pub index: u8,
    pub criterion_index: u8,
    pub reason_hash: [u8; 32],
    pub rejection_count: u8,
    pub deadline: i64,
    pub disputed: bool,
}

#[event]
pub struct MilestoneClaimedAfterTimeout {
    pub escrow: Pubkey,
    pub index: u8,
    pub amount: u64,
}

#[event]
pub struct MilestoneReclaimed {
    pub escrow: Pubkey,
    pub index: u8,
    pub amount: u64,
}

#[event]
pub struct EscrowCompleted {
    pub escrow: Pubkey,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[error_code]
pub enum BountyError {
    #[msg("Signer is not authorized for this action")]
    Unauthorized,
    #[msg("Client and freelancer must be different wallets")]
    SameParty,
    #[msg("Invalid freelancer address")]
    InvalidFreelancer,
    #[msg("Hash must not be empty")]
    InvalidHash,
    #[msg("Agreement version must be at least 1")]
    InvalidVersion,
    #[msg("Time window out of allowed range")]
    InvalidWindow,
    #[msg("Agreement must have between 1 and 5 milestones")]
    InvalidMilestoneCount,
    #[msg("Milestone amount must be greater than zero")]
    ZeroAmount,
    #[msg("Milestone deadline must be in the future")]
    DeadlineInPast,
    #[msg("Milestone deadline is too far in the future")]
    DeadlineTooFar,
    #[msg("Each milestone needs between 1 and 10 acceptance criteria")]
    InvalidCriteriaCount,
    #[msg("Milestone amounts must sum exactly to the total")]
    AmountMismatch,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Token mint is not the allowed BountyMind Devnet test mint")]
    InvalidMint,
    #[msg("Escrow is not in the required status")]
    InvalidEscrowStatus,
    #[msg("Milestone index out of range")]
    InvalidMilestoneIndex,
    #[msg("Milestone is not in the required state")]
    InvalidMilestoneState,
    #[msg("Agreement hash does not match")]
    HashMismatch,
    #[msg("Agreement version does not match")]
    VersionMismatch,
    #[msg("Review window has closed")]
    ReviewWindowClosed,
    #[msg("Review window is still open")]
    ReviewWindowOpen,
    #[msg("Deadline plus grace period has not passed")]
    ReclaimTooEarly,
    #[msg("Invalid acceptance criterion index")]
    InvalidCriterion,
    #[msg("Recipient token account is not owned by the expected party")]
    InvalidRecipient,
    #[msg("Vault balance is insufficient")]
    VaultInsufficient,
}
