import { UseGuards } from '@nestjs/common';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode, NotFoundException, Param, Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InvalidMoneyError, Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletAlreadyExistsError, WalletRepository } from '../../infrastructure/wallets/wallet.repository';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const view = (w: Wallet) => ({ id: w.id, playerId: w.playerId, balance: w.balance.toJSON(), version: w.version });

@UseGuards(ProviderAuthGuard)
@Controller('wallets')
export class WalletsController {
  constructor(private readonly wallets: WalletRepository) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const { playerId, initialBalance } = parse(body);
    const { wallet, opening } = Wallet.open({ id: randomUUID(), playerId, initialBalance });
    try {
      await this.wallets.insert(wallet, opening);
    } catch (err) {
      if (err instanceof WalletAlreadyExistsError) throw new ConflictException(err.message);
      throw err;
    }
    return view(wallet);
  }

  @Get(':walletId')
  async get(@Param('walletId') walletId: string) {
    const wallet = await this.wallets.findById(walletId);
    if (!wallet) throw new NotFoundException('Wallet not found');
    return view(wallet);
  }
}

function parse(body: unknown): { playerId: string; initialBalance: Money } {
  const b = body as { playerId?: unknown; initialBalance?: { amount?: unknown; currency?: unknown } } | null;
  if (typeof b?.playerId !== 'string' || !UUID_RE.test(b.playerId))
    throw new BadRequestException('playerId must be a UUID');
  const ib = b.initialBalance;
  if (typeof ib?.amount !== 'string' || typeof ib.currency !== 'string')
    throw new BadRequestException('initialBalance must be { amount: string, currency: string }');
  try {
    return { playerId: b.playerId.toLowerCase(), initialBalance: Money.from(ib.amount, ib.currency) };
  } catch (err) {
    if (err instanceof InvalidMoneyError) throw new BadRequestException(err.message);
    throw err;
  }
}
