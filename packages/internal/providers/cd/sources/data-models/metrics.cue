package metrics

#CloudWatchMetricStat: {
	namespace:  string
	metricName: string
	stat:       string
	period:     int & >=1
	dimensions?: [string]: string
}
