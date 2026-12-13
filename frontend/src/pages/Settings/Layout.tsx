import cn from "classnames";
import { Link, useSearchParams } from "react-router-dom";
import { cloudflareSettingsPath } from "src/hooks/useCloudflare";
import { T } from "src/locale";
import Cloudflare from "./Cloudflare";
import DefaultSite from "./DefaultSite";

export default function Layout() {
	const [params] = useSearchParams();
	const showCloudflare = params.get("tab") === "cloudflare";
	const settingsLink = "list-group-item list-group-item-action d-flex align-items-center";
	// Taken from https://preview.tabler.io/settings.html
	// Refer to that when updating this content

	return (
		<div className="card mt-4">
			<div className="card-status-top bg-teal" />
			<div className="card-table">
				<div className="card-header">
					<div className="row w-full">
						<h2 className="mt-1 mb-0">
							<T id="settings" />
						</h2>
					</div>
				</div>
				<div className="row g-0">
					<div className="col-12 col-md-3 border-end">
						<div className="card-body mt-0 pt-0">
							<div className="list-group list-group-transparent">
								<Link
									className={cn(settingsLink, { active: !showCloudflare })}
									aria-current={!showCloudflare ? "page" : undefined}
									to="/settings"
								>
									<T id="settings.default-site" />
								</Link>
								<Link
									className={cn(settingsLink, { active: showCloudflare })}
									aria-current={showCloudflare ? "page" : undefined}
									to={cloudflareSettingsPath}
								>
									<T id="cloudflare.settings" />
								</Link>
							</div>
						</div>
					</div>
					<div className="col-12 col-md-9 d-flex flex-column">
						{showCloudflare ? <Cloudflare /> : <DefaultSite />}
					</div>
				</div>
			</div>
		</div>
	);
}
