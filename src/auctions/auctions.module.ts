import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Auction } from "./auction.entity";
import { AuctionChangeLog } from "./auction-change.entity";
import { AuctionsController } from "./auctions.controller";
import { AuctionsService } from "./auctions.service";
import { TagsModule } from "../tags/tags.module";

import { AuctionFavorite } from "../favorites/auction-favorite.entity";
import { FavoriteChangeAlertService } from "../favorites/favorite-change-alert.service";
import { TelegramAlertService } from "../kakao-notify/telegram-alert.service";

@Module({
  imports: [TypeOrmModule.forFeature([Auction, AuctionChangeLog, AuctionFavorite]), TagsModule],
  controllers: [AuctionsController],
  providers: [AuctionsService, FavoriteChangeAlertService, TelegramAlertService],
  exports: [AuctionsService],
})
export class AuctionsModule {}
