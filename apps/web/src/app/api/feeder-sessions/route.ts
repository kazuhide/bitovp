import { createFeeder, GET as listFeeders } from "./handler";

export async function GET(req: Request) {
	return listFeeders(req);
}
export async function POST(req: Request) {
	return createFeeder(req);
}
