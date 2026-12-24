all: build deploy-staging

build:
	hugo

serve:
	hugo server -D

deploy-staging:
	rsync -avz --delete --delete-excluded --exclude='.DS_Store' public/ ramanan@funkaoshi.com:/home/ramanan/beta.save.vs.totalpartykill.ca/

deploy:
	rsync -avz --delete --delete-excluded --exclude='.DS_Store' public/ ramanan@funkaoshi.com:/home/ramanan/save.vs.totalpartykill.ca/

# Save the latest post from each blog in the blogroll, for the next build.
blogroll:
	python3 scripts/fetch-blogroll.py

prod: blogroll build deploy

staging: build deploy-staging

clean:
	rm -rf public/*

validate-urls:
	python3 scripts/validate-urls.py

audit:
	bash scripts/repo-audit.sh
