import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AgentService } from './agent.service';

const SIGNUP_URL = 'https://teojabi.com/agent.html';

function queryArgs(query: Record<string, any>) {
  const args: Record<string, any> = {};
  for (const key of Object.keys(query)) {
    const value = query[key];
    if (['districts', 'zones', 'usages'].includes(key)) {
      const values = Array.isArray(value) ? value : [value];
      args[key] = values.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean);
    } else {
      args[key] = Array.isArray(value) ? value[value.length - 1] : value;
    }
  }
  return args;
}

@Controller('api/v1/agent')
export class AgentController {
  constructor(private readonly agent: AgentService) {}

  @Post('mcp')
  async mcp(@Req() req: Request, @Body() body: any, @Res() res: Response) {
    res.status(200);
    const id = body?.id ?? null;
    const method = String(body?.method ?? '');
    if (!id && method.startsWith('notifications/')) {
      return res.status(202).end();
    }
    if (method === 'initialize') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: body?.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'teojabi-agent', version: '0.1.0' },
        },
      });
    }
    if (method === 'ping') return res.json({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return res.json({ jsonrpc: '2.0', id, result: { tools: this.agent.tools() } });
    if (method === 'tools/call') {
      const name = String(body?.params?.name ?? '');
      const hasKey = Boolean(String(req.headers?.authorization || req.headers?.['x-api-key'] || '').trim());
      const requiresKey = name === 'save_to_favorites';
      let auth: any = null;
      if (hasKey || requiresKey) {
        auth = await this.agent.authenticate(req);
        if (!auth.ok) {
          return res.status(auth.status).json({
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: String(auth.body.message || 'authentication required'), data: { status: auth.status, signup_url: SIGNUP_URL } },
          });
        }
      }
      const args = body?.params?.arguments && typeof body.params.arguments === 'object' ? body.params.arguments : {};
      try {
        const result = await this.agent.callTool(name, args, auth?.userId);
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
            isError: false,
          },
        });
      } catch (error) {
        return res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : 'tool failed' }) }],
            isError: true,
          },
        });
      }
    }
    return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  @Get('openapi.json')
  openapi() {
    return this.agent.openApi();
  }

  @Get('llms.txt')
  llms(@Res() res: Response) {
    res.type('text/plain; charset=utf-8').send([
      '# Teojabi Agent API',
      'MCP endpoint: https://api.teojabi.com/api/v1/agent/mcp',
      'OpenAPI: https://api.teojabi.com/api/v1/agent/openapi.json',
      'Signup/API key page: https://teojabi.com/agent.html',
      'Tools: search_listings, search_rentals, list_auctions, get_auction, list_onbid, get_onbid, get_parcel_basic, get_parcel_details, get_nearby_transactions, get_commercial, save_to_favorites',
      '공시·원문 기반 사실 요약이며, 실제 거래·입찰 전 공식 등기/현장 확인이 필요합니다.',
    ].join('\n'));
  }

  @Get('api/health')
  health() {
    return { status: 'ready', at: new Date().toISOString() };
  }

  private async authOrRes(req: Request, res: Response) {
    try {
      const auth = await this.agent.authenticate(req);
      if (!auth.ok) {
        res.status(auth.status).json(auth.body);
        return false;
      }
      return true;
    } catch (error) {
      res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'auth failed' });
      return false;
    }
  }

  @Get('api/search-listings')
  async searchListings(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.searchListings(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'search failed' }); }
  }

  @Get('api/rentals')
  async rentals(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.searchRentals(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'rental search failed' }); }
  }

  @Get('api/auctions')
  async auctions(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.listAuctions(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'auction failed' }); }
  }

  @Get('api/auctions/:docid')
  async auction(@Req() req: Request, @Res() res: Response, @Param('docid') docid: string) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.getAuction(docid)); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'auction failed' }); }
  }

  @Get('api/onbid')
  async onbidList(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.listOnbid(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'onbid failed' }); }
  }

  @Get('api/onbid/:key')
  async onbid(@Req() req: Request, @Res() res: Response, @Param('key') key: string) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.getOnbid(key)); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'onbid failed' }); }
  }

  @Get('api/parcel-basic/:pnu')
  async parcelBasic(@Req() req: Request, @Res() res: Response, @Param('pnu') pnu: string) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.parcelBasic(pnu)); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'parcel failed' }); }
  }

  @Get('api/parcel-details/:pnu')
  async parcelDetails(@Req() req: Request, @Res() res: Response, @Param('pnu') pnu: string) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.parcelDetails(pnu)); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'parcel failed' }); }
  }

  @Get('api/nearby-transactions')
  async nearby(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.nearbyTransactions(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'nearby failed' }); }
  }

  @Get('api/commercial')
  async commercial(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, any>) {
    if (!(await this.authOrRes(req, res))) return;
    try { res.json(await this.agent.commercial(queryArgs(query))); }
    catch (error) { res.status(502).json({ status: 'error', message: error instanceof Error ? error.message : 'commercial failed' }); }
  }

  @Post('api/favorites')
  async saveFavorites(@Req() req: Request, @Res() res: Response, @Body() body: any) {
    try {
      const auth = await this.agent.authenticate(req);
      if (!auth.ok) return res.status(auth.status).json(auth.body);
      res.json(await this.agent.callTool('save_to_favorites', body?.listing_ids ? body : { listing_ids: body?.listing_ids }, auth.userId));
    } catch (error) {
      res.status(400).json({ status: 'error', message: error instanceof Error ? error.message : 'favorite save failed' });
    }
  }
}
