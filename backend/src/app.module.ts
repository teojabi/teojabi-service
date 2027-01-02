import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { PropertiesModule } from './properties/properties.module';
import { ReservationsModule } from './reservations/reservations.module';
import { PublicDataModule } from './public-data/public-data.module';
import { ScheduleModule } from '@nestjs/schedule';
import { SupabaseModule } from './supabase/supabase.module';
import { FavoritesModule } from './favorites/favorites.module';
import { SettingsModule } from './settings/settings.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { EmailVerificationModule } from './email-verification/email-verification.module';
import { DiscoveryModule } from './discovery/discovery.module';
import { AdminAccessModule } from './admin-access/admin-access.module';
import { ArchitectsModule } from './architects/architects.module';
import { NotificationsModule } from './notifications/notifications.module';
import { EventsModule } from './events/events.module';
import { PreferencesModule } from './preferences/preferences.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { AgentModule } from './agent/agent.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    PrismaModule,
    AuthModule,
    UsersModule,
    PropertiesModule,
    ReservationsModule,
    PublicDataModule,
    ScheduleModule.forRoot(),
    SupabaseModule,
    FavoritesModule,
    SettingsModule,
    SubscriptionsModule,
    EmailVerificationModule,
    DiscoveryModule,
    AdminAccessModule,
    ArchitectsModule,
    NotificationsModule,
    EventsModule,
    PreferencesModule,
    ApiKeysModule,
    AgentModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
